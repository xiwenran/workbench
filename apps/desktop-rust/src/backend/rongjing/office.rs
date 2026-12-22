use super::{
    check_running, copy_verified_export_image, export_dir_id, export_directory_is_current,
    export_file_stamp, export_parent, is_thread_id, open_read_only, verify_output_project, Backend,
    ExportImageProof, RunningJob,
};
use crate::backend::document_export::{
    self, Converter, DocumentSnapshot, Format, SelectedDocument,
};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};
use tempfile::{NamedTempFile, TempDir};

#[derive(Clone)]
pub(super) struct Asset {
    id: String,
    project: String,
    location: AssetLocation,
    name: String,
    stamp: super::ExportFileStamp,
    snapshot: DocumentSnapshot,
}

#[derive(Clone)]
enum AssetLocation {
    Session(Arc<TempDir>),
    Legacy {
        path: PathBuf,
        directory: Arc<Dir>,
        identity: crate::file_identity::Identity,
        historical_digest: bool,
    },
}

fn safe_office_filename(name: &str) -> Result<String, String> {
    let clean_name = name.trim();
    if clean_name.is_empty()
        || clean_name.starts_with('.')
        || clean_name.encode_utf16().count() > 180
        || clean_name
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':'))
    {
        return Err("所选资料名称无效".into());
    }
    let mut components = Path::new(clean_name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(clean_name.to_owned()),
        _ => Err("所选资料名称无效".into()),
    }
}

pub(super) fn upload(
    backend: &Backend,
    project: &str,
    prior: &Path,
    name: &str,
    source: NamedTempFile,
    bytes: u64,
) -> Result<Value, String> {
    use super::{project_root, self_project_changed, source_directory, writable_project};
    use std::sync::atomic::Ordering;

    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let clean_name = safe_office_filename(name)?;
    let selected = extension(Path::new(&clean_name))?;
    let root = project_root(backend, project)?;
    if root != prior {
        return Err("导入期间原融景项目已变化".into());
    }
    let root_id = writable_project(backend, project, &root)?;
    let sandbox = source_directory(backend, project)?;
    let directory = tempfile::Builder::new()
        .prefix("office-")
        .tempdir_in(&sandbox)
        .map_err(|_| "不能建立资料副本目录")?;
    let copy = directory.path().join(&clean_name);
    if copy.parent() != Some(directory.path()) {
        return Err("所选资料名称无效".into());
    }
    source
        .persist_noclobber(&copy)
        .map_err(|_| "无法保存资料副本")?;
    let mut file = open_read_only(&copy).map_err(|_| "无法读取资料副本")?;
    let stamp = export_file_stamp(&file)?;
    if stamp.1 != bytes {
        return Err("资料副本大小与上传字节不符".into());
    }
    let snapshot = DocumentSnapshot::inspect(&mut file, selected)?;
    if export_file_stamp(&file)? != stamp
        || backend.closing.load(Ordering::Acquire)
        || self_project_changed(backend, project, &root, root_id)?
    {
        return Err("登记期间资料或融景工作区已变化".into());
    }
    let suffix = Path::new(&clean_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .ok_or("资料扩展名无效")?;
    let id = format!("{}.{}", uuid::Uuid::new_v4(), suffix.to_ascii_lowercase());
    let result = json!({"assetId":id,"kind":"office","name":clean_name,"bytes":bytes});
    let asset = Asset {
        id: id.clone(),
        project: project.into(),
        location: AssetLocation::Session(Arc::new(directory)),
        name: clean_name,
        stamp,
        snapshot,
    };
    backend
        .rongjing
        .office_assets
        .lock()
        .map_err(|_| "资料登记暂不可用")?
        .insert(id, asset);
    Ok(result)
}

#[cfg(target_os = "macos")]
pub(in crate::backend) fn register(
    backend: &Backend,
    project: &str,
    file: &Path,
) -> Result<Value, String> {
    use super::{project_root, self_project_changed, source_directory, writable_project};
    use std::sync::atomic::Ordering;

    let root = project_root(backend, project)?;
    let root_id = writable_project(backend, project, &root)?;
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let file = dunce::canonicalize(file).map_err(|_| "所选资料不可读取")?;
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.starts_with('.') && !name.contains('\\') && !name.chars().any(char::is_control)
        })
        .ok_or("所选资料名称无效")?
        .to_owned();
    let selected = extension(&file)?;
    let source = document_export::select_documents(vec![file], selected)?
        .pop()
        .ok_or("请选择一份资料")?;
    let sandbox = source_directory(backend, project)?;
    let directory = tempfile::Builder::new()
        .prefix("office-")
        .tempdir_in(&sandbox)
        .map_err(|_| "不能建立资料副本目录")?;
    let copy = directory.path().join(&name);
    let snapshot = source.copy_snapshot(&copy, selected)?;
    let bytes = snapshot.bytes;
    let stamp = export_file_stamp(&open_read_only(&copy).map_err(|_| "无法读取资料副本")?)?;
    if stamp.1 != bytes
        || backend.closing.load(Ordering::Acquire)
        || self_project_changed(backend, project, &root, root_id)?
    {
        return Err("登记期间资料或融景工作区已变化".into());
    }
    let suffix = Path::new(&name)
        .extension()
        .and_then(|ext| ext.to_str())
        .ok_or("资料扩展名无效")?;
    let id = format!("{}.{}", uuid::Uuid::new_v4(), suffix.to_ascii_lowercase());
    let result = json!({"assetId":id,"kind":"office","name":name,"bytes":bytes});
    let asset = Asset {
        id: id.clone(),
        project: project.into(),
        location: AssetLocation::Session(Arc::new(directory)),
        name,
        stamp,
        snapshot,
    };
    backend
        .rongjing
        .office_assets
        .lock()
        .map_err(|_| "资料登记暂不可用")?
        .insert(id, asset);
    Ok(result)
}

fn extension(file: &Path) -> Result<Format, String> {
    match file
        .extension()
        .and_then(|part| part.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("ppt" | "pptx") => Ok(Format::PowerPoint),
        Some("doc" | "docx") => Ok(Format::Word),
        _ => Err("请选择 PPT、PPTX、DOC 或 DOCX 资料".into()),
    }
}

fn legacy_id(id: &str) -> bool {
    id.rsplit_once('.').is_some_and(|(uuid, suffix)| {
        is_thread_id(uuid) && matches!(suffix, "ppt" | "pptx" | "doc" | "docx")
    })
}

fn read_legacy_asset(
    project: &str,
    root: &Path,
    owner: (u64, u64),
    id: &str,
) -> Result<Asset, String> {
    if !legacy_id(id) {
        return Err("资料未在当前融景工作区登记，请重新导入".into());
    }
    let held =
        Dir::open_ambient_dir(root, ambient_authority()).map_err(|_| "旧融景项目目录不可读取")?;
    let actual = export_dir_id(&held)?;
    if (actual.device, actual.inode) != owner || !export_directory_is_current(root, &actual) {
        return Err("旧资料所属项目目录已变化".into());
    }
    let directory = held
        .open_dir_nofollow(".rongjing")
        .and_then(|path| path.open_dir_nofollow("assets"))
        .map_err(|_| "资料未在当前融景工作区登记，请重新导入")?;
    let path = root.join(".rongjing/assets");
    let identity = export_dir_id(&directory)?;
    if !export_directory_is_current(&path, &identity) {
        return Err("旧资料目录已变化".into());
    }
    let meta = crate::workspace::read_scoped_bytes(&directory, &format!("{id}.json"), 16 * 1024)
        .map_err(|_| "旧资料登记回执不可读取")?
        .ok_or("资料未在当前融景工作区登记，请重新导入")?;
    let meta: Value = serde_json::from_slice(&meta).map_err(|_| "旧资料登记回执格式无效")?;
    let name = meta["name"]
        .as_str()
        .filter(|name| {
            !name.trim().is_empty()
                && name.encode_utf16().count() <= 180
                && !name
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '/' | '\\'))
        })
        .ok_or("旧资料的原名称无效")?;
    let suffix = Path::new(id).extension().unwrap_or_default();
    if meta["assetId"] != id
        || meta["kind"] != "office"
        || !Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(suffix))
    {
        return Err("旧资料编号、类型或名称与登记不符".into());
    }
    let mut file =
        super::open_export_source(&directory, Path::new(id)).map_err(|_| "旧资料文件不可读取")?;
    let stamp = export_file_stamp(&file)?;
    if meta["bytes"].as_u64() != Some(stamp.1) {
        return Err("旧资料文件与登记的大小不符".into());
    }
    let snapshot = DocumentSnapshot::inspect(&mut file, extension(Path::new(id))?)?;
    let historical_digest = if let Some(expected) = meta.get("sha256") {
        if !expected
            .as_str()
            .is_some_and(|expected| expected.eq_ignore_ascii_case(&snapshot.digest_hex()))
        {
            return Err("旧资料的现有字节与登记摘要不符".into());
        }
        true
    } else {
        false
    };
    if export_file_stamp(&file)? != stamp
        || !export_directory_is_current(&path, &identity)
        || !export_directory_is_current(root, &actual)
    {
        return Err("核对期间旧资料或项目目录已变化".into());
    }
    Ok(Asset {
        id: id.into(),
        project: project.into(),
        name: name.into(),
        stamp,
        snapshot,
        location: AssetLocation::Legacy {
            path,
            directory: Arc::new(directory),
            identity,
            historical_digest,
        },
    })
}

impl Asset {
    fn document(&self, format: Format) -> Result<SelectedDocument, String> {
        let (path, file) = match &self.location {
            AssetLocation::Session(directory) => {
                let path = directory.path().join(&self.name);
                let file = open_read_only(&path).map_err(|_| "资料副本已变化，请重新导入")?;
                (path, file)
            }
            AssetLocation::Legacy {
                path,
                directory,
                identity,
                ..
            } => {
                if !export_directory_is_current(path, identity) {
                    return Err("旧资料目录已变化，请重新核对".into());
                }
                let file = super::open_export_source(directory, Path::new(&self.id))
                    .map_err(|_| "旧资料已变化，请重新核对")?;
                (path.join(&self.id), file)
            }
        };
        if export_file_stamp(&file)? != self.stamp {
            return Err("已登记资料发生变化，请重新核对".into());
        }
        let document = SelectedDocument::from_opened(path, format, file, self.snapshot.clone())?
            .keep_name(self.name.clone());
        #[cfg(target_os = "macos")]
        let document = if matches!(&self.location, AssetLocation::Legacy { .. }) {
            document.unknown_download_origin()
        } else {
            document
        };
        Ok(document)
    }
}

pub(super) struct Job {
    assets: Vec<Asset>,
    format: Format,
    converter: Converter,
    max_pages: u32,
}

impl Job {
    pub(super) fn load(
        backend: &Backend,
        project: &str,
        root: &Path,
        owner: (u64, u64),
        input: &Value,
    ) -> Result<Self, String> {
        if input.get("outputDirectory").is_some() {
            return Err("请先在项目内生成页图，完成后使用 export 选择保存目录".into());
        }
        let format = match input["documentType"].as_str() {
            Some("ppt") => Format::PowerPoint,
            Some("word") => Format::Word,
            _ => return Err("请选择 PPT 或 Word 导图".into()),
        };
        let backend_choice = input
            .get("backend")
            .map(|value| value.as_str().ok_or("资料转换方式无效"))
            .transpose()?;
        let converter = Converter::from_selection(backend_choice, format)?;
        let max_pages = input["maxPages"]
            .as_u64()
            .filter(|value| (1..=500).contains(value))
            .ok_or("每份资料请选择导出 1 至 500 页")? as u32;
        let variants = input["assetIds"]
            .as_array()
            .filter(|items| (1..=500).contains(&items.len()))
            .ok_or("请选择 1 至 500 份已登记资料")?;
        let mut seen = HashSet::new();
        let assets = variants
            .iter()
            .map(|item| {
                let id = item
                    .as_str()
                    .filter(|id| (is_thread_id(id) || legacy_id(id)) && seen.insert(*id))
                    .ok_or("资料编号无效或重复")?;
                let registered = backend
                    .rongjing
                    .office_assets
                    .lock()
                    .map_err(|_| "资料登记暂不可读取")?
                    .get(id)
                    .cloned();
                let asset = match registered {
                    Some(asset) if asset.project == project => asset,
                    Some(_) => return Err("资料不属于当前融景工作区".into()),
                    None => read_legacy_asset(project, root, owner, id)?,
                };
                let ext = Path::new(&asset.name)
                    .extension()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default();
                if !format
                    .extensions()
                    .contains(&ext.to_ascii_lowercase().as_str())
                {
                    return Err("资料扩展名与当前导图类型不一致".into());
                }
                Ok(asset)
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Self {
            assets,
            format,
            converter,
            max_pages,
        })
    }

    pub(super) fn total(&self) -> usize {
        self.assets.len()
    }

    pub(super) fn legacy_size_only_count(&self) -> usize {
        self.assets
            .iter()
            .filter(|asset| {
                matches!(
                    &asset.location,
                    AssetLocation::Legacy {
                        historical_digest: false,
                        ..
                    }
                )
            })
            .count()
    }

    fn documents(&self) -> Result<Vec<SelectedDocument>, String> {
        self.assets
            .iter()
            .map(|asset| asset.document(self.format))
            .collect()
    }

    pub(super) fn run(
        self,
        backend: &Backend,
        job: &RunningJob,
        project: &Path,
        project_identity: (u64, u64),
        id: &str,
    ) -> Result<(), String> {
        check_running(backend, job)?;
        verify_output_project(backend, job, project, project_identity)?;
        let _rendering = backend
            .rongjing
            .renderer
            .lock()
            .map_err(|_| "资料转换任务暂不可用")?;
        let stop = job
            .document_stop
            .as_deref()
            .ok_or("资料转换任务状态不可读取")?;
        let scratch = tempfile::tempdir().map_err(|_| "资料页图暂存目录不可建立")?;
        let scratch_path =
            dunce::canonicalize(scratch.path()).map_err(|_| "资料页图暂存目录不可读取")?;
        let output = document_export::export(
            self.documents()?,
            self.format,
            self.max_pages,
            &scratch_path,
            self.converter,
            stop,
        )?;
        check_running(backend, job)?;
        if output.pages.is_empty() {
            return Err("未取得可保存的资料页图".into());
        }
        if output.directory().parent() != Some(scratch_path.as_path()) {
            return Err("资料页图不属于本次任务".into());
        }
        let source_root = Dir::open_ambient_dir(&scratch_path, ambient_authority())
            .map_err(|_| "资料页图暂存目录不可读取")?;
        let source_name = output.directory().file_name().ok_or("资料页图位置无效")?;
        let source = source_root
            .open_dir_nofollow(source_name)
            .map_err(|_| "资料页图不可读取")?;
        let source_id = export_dir_id(&source)?;
        verify_output_project(backend, job, project, project_identity)?;
        let held = Dir::open_ambient_dir(project, ambient_authority())
            .map_err(|_| "原项目目录不可读取")?;
        let held_id = export_dir_id(&held)?;
        if (held_id.device, held_id.inode) != project_identity {
            return Err("任务所属项目已变化".into());
        }
        match held.create_dir("visuals") {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err("原项目成品目录不可建立".into()),
        }
        let visuals = project.join("visuals");
        let store = held
            .open_dir_nofollow("visuals")
            .map_err(|_| "原项目成品目录不可读取")?;
        let store_id = export_dir_id(&store)?;
        let bundle = format!("资料页图-{}", uuid::Uuid::new_v4().simple());
        if !export_directory_is_current(&visuals, &store_id) {
            return Err("原项目成品目录已变化".into());
        }
        store
            .create_dir(&bundle)
            .map_err(|_| "项目页图目录不可建立")?;
        let target = store
            .open_dir_nofollow(&bundle)
            .map_err(|_| "项目页图目录不可读取")?;
        let target_path = visuals.join(bundle);
        let identity = export_dir_id(&target)?;
        {
            let mut row = job.row.lock().map_err(|_| "资料转换任务状态不可写")?;
            row["total"] = json!(output.pages.len());
            if output.has_failures() {
                row["documentFailures"] = json!(output)["failures"].clone();
            }
        }
        for page in &output.pages {
            check_running(backend, job)?;
            verify_output_project(backend, job, project, project_identity)?;
            if !export_directory_is_current(&target_path, &identity)
                || !export_directory_is_current(output.directory(), &source_id)
            {
                return Err("项目页图目录已变化".into());
            }
            let asset = self
                .assets
                .get(page.source_index)
                .ok_or("页图资料编号无法核对")?;
            let folder = export_parent(&target, &page.relative, true)?;
            let name = page.relative.file_name().ok_or("页图名称无效")?;
            let folder_id = export_dir_id(&folder)?;
            let written =
                copy_verified_export_image(&source, &page.relative, &folder, name, &page.proof)?;
            let file = target_path.join(&page.relative);
            let parent = file.parent().ok_or("页图路径无效")?;
            verify_output_project(backend, job, project, project_identity)?;
            if !export_directory_is_current(parent, &folder_id)
                || export_file_stamp(&open_read_only(&file).map_err(|_| "项目页图回读失败")?)?
                    != written
            {
                return Err("本次写入的页图已变化".into());
            }
            let relative = file
                .strip_prefix(project)
                .map_err(|_| "页图超出原项目")?
                .to_str()
                .ok_or("页图路径无效")?;
            let mut row = job.row.lock().map_err(|_| "资料转换任务状态不可写")?;
            let results = row["results"]
                .as_array_mut()
                .ok_or("资料转换任务格式无效")?;
            let index = results.len();
            let proof = ExportImageProof {
                stamp: written,
                digest: page.proof.digest,
            };
            results.push(json!({"id":uuid::Uuid::new_v4(),"groupId":asset.id,"templateKey":"office","artifactId":format!("rongjing::{id}:{index}"),
                "imagePath":relative.replace('\\', "/"),"kind":"image","sourceKey":asset.id,"sourceName":asset.name,
                "publishRel":page.relative.to_string_lossy().replace('\\', "/"),"sourceProof":proof,
                "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
            row["completed"] = json!(index + 1);
        }
        verify_output_project(backend, job, project, project_identity)?;
        if output.has_failures() {
            return Err("部分资料未完成，已保留成功页图和逐份失败原因".into());
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn rongjing_legacy_office_uses_the_original_receipt_and_detects_changed_bytes() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let directory = root.join(".rongjing/assets");
    fs::create_dir_all(&directory).unwrap();
    let id = "10111213-1415-4617-8819-202122232425.pptx";
    let file = directory.join(id);
    let bytes = b"legacy receipt fixture";
    fs::write(&file, bytes).unwrap();
    let sidecar = directory.join(format!("{id}.json"));
    let entry = json!({"assetId":id,"name":"课堂原件.PPTX","kind":"office","bytes":bytes.len()});
    fs::write(&sidecar, entry.to_string()).unwrap();
    let root_id =
        export_dir_id(&Dir::open_ambient_dir(&root, ambient_authority()).unwrap()).unwrap();
    let identity = (root_id.device, root_id.inode);
    let old = read_legacy_asset("project", &root, identity, id).unwrap();
    assert_eq!(old.name, "课堂原件.PPTX");
    let copied = root.join("copied.pptx");
    old.document(Format::PowerPoint)
        .unwrap()
        .copy_snapshot(&copied, Format::PowerPoint)
        .unwrap();
    assert_eq!(fs::read(&copied).unwrap(), bytes);
    #[cfg(target_os = "macos")]
    {
        assert!(old.snapshot.quarantine_marker().is_none());
        let marked =
            DocumentSnapshot::inspect(&mut fs::File::open(&copied).unwrap(), Format::PowerPoint)
                .unwrap();
        assert_eq!(
            marked.quarantine_marker(),
            Some(b"0081;00000000;Content Workbench;".as_slice())
        );
    }
    let mut verified = entry.clone();
    verified["sha256"] = json!(old.snapshot.digest_hex());
    fs::write(&sidecar, verified.to_string()).unwrap();
    let verified = read_legacy_asset("project", &root, identity, id).unwrap();
    assert!(matches!(
        verified.location,
        AssetLocation::Legacy {
            historical_digest: true,
            ..
        }
    ));
    let mut replaced = bytes.to_vec();
    replaced[0] ^= 1;
    let modified = fs::metadata(&file).unwrap().modified().unwrap();
    fs::write(&file, replaced).unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(modified))
        .unwrap();
    assert!(old
        .document(Format::PowerPoint)
        .unwrap()
        .copy_snapshot(&root.join("refused.pptx"), Format::PowerPoint)
        .is_err());
    assert!(read_legacy_asset("project", &root, identity, id)
        .err()
        .unwrap()
        .contains("摘要不符"));
    let mut bad = entry;
    bad["name"] = json!("../另一份.PPTX");
    fs::write(&sidecar, bad.to_string()).unwrap();
    assert!(read_legacy_asset("project", &root, identity, id).is_err());
}

#[cfg(test)]
#[test]
fn office_upload_filename_rejects_windows_drive_prefix_and_traversal() {
    assert_eq!(
        safe_office_filename("五年级上册第八单元.pptx").unwrap(),
        "五年级上册第八单元.pptx"
    );
    for rejected in [
        "C:evil.pptx",
        "C:\\evil.pptx",
        "../evil.pptx",
        "a/b.pptx",
        ".hidden.pptx",
        "  ",
    ] {
        assert!(
            safe_office_filename(rejected).is_err(),
            "应拒绝危险文件名: {rejected}"
        );
    }
}
