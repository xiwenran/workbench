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
use std::{collections::HashSet, path::Path, sync::Arc};
use tempfile::TempDir;

#[derive(Clone)]
pub(super) struct Asset {
    id: String,
    project: String,
    directory: Arc<TempDir>,
    name: String,
    stamp: super::ExportFileStamp,
    snapshot: DocumentSnapshot,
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
    let id = uuid::Uuid::new_v4().to_string();
    let result = json!({"assetId":id,"kind":"office","name":name,"bytes":bytes});
    let asset = Asset {
        id: id.clone(),
        project: project.into(),
        directory: Arc::new(directory),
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

#[cfg(target_os = "macos")]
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

pub(super) struct Job {
    assets: Vec<Asset>,
    format: Format,
    converter: Converter,
    max_pages: u32,
}

impl Job {
    pub(super) fn load(backend: &Backend, project: &str, input: &Value) -> Result<Self, String> {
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
        let registered = backend
            .rongjing
            .office_assets
            .lock()
            .map_err(|_| "资料登记暂不可读取")?;
        let mut seen = HashSet::new();
        let assets = variants
            .iter()
            .map(|item| {
                let id = item
                    .as_str()
                    .filter(|id| is_thread_id(id) && seen.insert(*id))
                    .ok_or("资料编号无效或重复")?;
                let asset = registered
                    .get(id)
                    .filter(|asset| asset.project == project)
                    .ok_or("资料未在当前融景会话登记，请重新导入")?;
                let ext = Path::new(&asset.name)
                    .extension()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default();
                if !format
                    .extensions()
                    .contains(&ext.to_ascii_lowercase().as_str())
                {
                    return Err("资料扩展名与当前导图类型不一致");
                }
                Ok(asset.clone())
            })
            .collect::<Result<Vec<_>, _>>()?;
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

    fn documents(&self) -> Result<Vec<SelectedDocument>, String> {
        self.assets
            .iter()
            .map(|asset| {
                let path = asset.directory.path().join(&asset.name);
                let file = open_read_only(&path).map_err(|_| "资料副本已变化，请重新导入")?;
                if export_file_stamp(&file)? != asset.stamp {
                    return Err("资料副本已变化，请重新导入".into());
                }
                SelectedDocument::from_opened(path, self.format, file, asset.snapshot.clone())
            })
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
