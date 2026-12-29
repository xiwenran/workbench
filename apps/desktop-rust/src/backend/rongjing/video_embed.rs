use super::{
    check_running, decode, music, project_root, safe_name, source_directory, template, unchanged,
    unique_directory, verify_output_project, Backend, RunningJob, Template, MAX_PREVIEW,
};
use crate::{
    backend::products::{ambient, directory_current, metadata, read_limited},
    media::video::embed::{self, Screen, Worker},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

struct Asset {
    id: String,
    root: PathBuf,
    name: String,
    format: &'static str,
    sha: String,
}

const MAX_CLI_VIDEO_UPLOAD: u64 = 512 * 1024 * 1024;

pub(in crate::backend) fn register(
    backend: &Backend,
    project: &str,
    file: &Path,
) -> Result<Value, String> {
    use std::io::Read;
    use std::sync::atomic::Ordering;

    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let selected = project_root(backend, project)?;
    let dir = source_directory(backend, project)?;
    let canonical = dunce::canonicalize(file).map_err(|_| "所选视频不可读取")?;
    let name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.starts_with('.')
                && name.len() <= 720
                && !name.chars().any(|ch| ch.is_control() || "/\\".contains(ch))
        })
        .ok_or("视频文件名称无效")?
        .to_owned();
    let mut source = std::fs::File::open(&canonical).map_err(|_| "所选视频不可读取")?;
    let meta = source.metadata().map_err(|_| "所选视频不可读取")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_CLI_VIDEO_UPLOAD {
        return Err("请选择 512 MB 以内的普通视频文件".into());
    }
    let mut temp = NamedTempFile::new_in(&dir).map_err(|_| "视频暂存失败")?;
    let bytes = io::copy(&mut (&mut source).take(MAX_CLI_VIDEO_UPLOAD + 1), &mut temp)
        .map_err(|_| "视频读取失败")?;
    if bytes == 0 || bytes > MAX_CLI_VIDEO_UPLOAD {
        return Err("视频文件大小超出限制".into());
    }
    temp.flush().map_err(|_| "视频暂存失败")?;
    upload(backend, project, &selected, &dir, &name, temp, bytes)
}

pub(super) fn upload(
    backend: &Backend,
    project: &str,
    prior: &Path,
    dir: &Path,
    name: &str,
    source: NamedTempFile,
    bytes: u64,
) -> Result<Value, String> {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .ok_or("请选择支持的视频文件")?;
    let format = embed::format_for(&ext).ok_or("视频文件格式不支持")?;
    if name.starts_with('.')
        || name.len() > 720
        || name.chars().any(|ch| ch.is_control() || "/\\".contains(ch))
    {
        return Err("视频文件名称无效".into());
    }
    let worker =
        Worker::load(&backend.engine.resources_dir).map_err(|error| error.to_string())?;
    worker
        .inspect(source.path(), format)
        .map_err(|error| error.to_string())?;
    let digest = music::hash_copy(
        source.reopen().map_err(|_| "无法读取已导入视频")?,
        io::sink(),
    )
    .map_err(|_| "无法核对已导入视频")?;
    if project_root(backend, project)? != prior || source_directory(backend, project)? != dir {
        return Err("导入期间原融景项目已变化".into());
    }
    let anchor = ambient(dir)?;
    directory_current(dir, &anchor)?;
    let id = format!("{}.{}", Uuid::new_v4(), ext);
    source
        .persist_noclobber(dir.join(&id))
        .map_err(|_| "无法登记视频素材")?;
    let record = json!({"assetId":id,"name":name,"kind":"video","bytes":bytes,"sha256":digest});
    super::write_new(
        &dir.join(format!("{id}.json")),
        record.to_string().as_bytes(),
    )?;
    Ok(record)
}

impl Asset {
    fn load(
        backend: &Backend,
        project: &str,
        project_root: &Path,
        id: &str,
    ) -> Result<Self, String> {
        let (uuid, ext) = id.rsplit_once('.').ok_or("视频素材标识无效")?;
        let format = embed::format_for(ext)
            .filter(|_| super::is_thread_id(uuid))
            .ok_or("视频素材标识无效")?;
        let session = source_directory(backend, project)?;
        let root = if session.join(id).exists() {
            session
        } else {
            project_root.join(".rongjing/assets")
        };
        let dir = ambient(&root)?;
        directory_current(&root, &dir)?;
        let record: Value =
            serde_json::from_slice(&read_limited(&dir, &format!("{id}.json"), 16 * 1024)?)
                .map_err(|_| "视频素材记录无效")?;
        let file = metadata(&dir, id, music::MAX_UPLOAD)?;
        let bytes = file.metadata().map_err(|_| "视频素材无法核对")?.len();
        if record["assetId"] != id || record["kind"] != "video" || record["bytes"] != bytes {
            return Err("视频素材与原导入记录不一致".into());
        }
        let name = record["name"]
            .as_str()
            .and_then(|name| name.rsplit(['/', '\\']).next())
            .and_then(|name| Path::new(name).file_stem()?.to_str())
            .map(safe_name)
            .ok_or("视频素材名称无效")?;
        let sha = match record.get("sha256") {
            Some(sha) => sha
                .as_str()
                .filter(|sha| {
                    sha.len() == 64
                        && sha
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
                .ok_or("视频素材摘要无效")?
                .to_owned(),
            None => music::hash_copy(file, io::sink()).map_err(|_| "原视频素材摘要无法核对")?,
        };
        Ok(Self {
            id: id.into(),
            root,
            name,
            format,
            sha,
        })
    }

    fn freeze(&self, tmp: &Path) -> Result<NamedTempFile, String> {
        let dir = ambient(&self.root)?;
        directory_current(&self.root, &dir)?;
        let source = metadata(&dir, &self.id, music::MAX_UPLOAD)?;
        let mut target = tempfile::Builder::new()
            .tempfile_in(tmp)
            .map_err(|_| "视频素材暂存失败")?;
        let observed = music::hash_copy(source, &mut target).map_err(|_| "无法读取原视频素材")?;
        if observed != self.sha {
            return Err("原视频素材已变化，请重新导入".into());
        }
        target.flush().map_err(|_| "视频素材暂存失败")?;
        Ok(target)
    }
}

pub(super) struct Job {
    sources: Vec<(Asset, Vec<String>)>,
    templates: BTreeMap<String, Template>,
    width: u32,
    strength: u8,
}

fn source_plan(input: &Value) -> Result<Vec<(&str, Vec<&str>)>, String> {
    let plan = if let Some(assignments) = input.get("assignments") {
        if input.get("assetIds").is_some() || input.get("templateKeys").is_some() {
            return Err("提交逐段模板时请选择一种视频提交格式".into());
        }
        assignments
            .as_array()
            .filter(|rows| (1..=100).contains(&rows.len()))
            .ok_or("请选择原视频")?
            .iter()
            .map(|row| {
                let asset = row["assetId"].as_str().ok_or("视频素材标识无效")?;
                Ok((asset, template_keys(&row["templateKeys"])?))
            })
            .collect::<Result<Vec<_>, String>>()?
    } else {
        let ids = input["assetIds"]
            .as_array()
            .filter(|rows| (1..=100).contains(&rows.len()))
            .ok_or("请选择原视频")?;
        let shared = template_keys(&input["templateKeys"])?;
        ids.iter()
            .map(|id| Ok((id.as_str().ok_or("视频素材标识无效")?, shared.clone())))
            .collect::<Result<Vec<_>, String>>()?
    };
    let mut seen = HashSet::new();
    if plan.iter().any(|(id, _)| !seen.insert(*id)) {
        return Err("视频素材重复".into());
    }
    if plan.iter().map(|(_, keys)| keys.len()).sum::<usize>() > 100 {
        return Err("一次最多导出 100 个套图视频".into());
    }
    Ok(plan)
}

#[cfg(test)]
#[test]
fn rongjing_video_template_plan_preserves_each_clips_choices_and_legacy_batch() {
    let explicit = json!({"assignments":[{"assetId":"first","templateKeys":["A","B"]},
        {"assetId":"second","templateKeys":["B"]}]});
    assert_eq!(
        source_plan(&explicit).unwrap(),
        vec![("first", vec!["A", "B"]), ("second", vec!["B"])]
    );
    let legacy = json!({"assetIds":["first","second"],"templateKeys":["A","B"]});
    assert_eq!(
        source_plan(&legacy).unwrap(),
        vec![("first", vec!["A", "B"]), ("second", vec!["A", "B"])]
    );
    let conflict =
        json!({"assignments":[{"assetId":"first","templateKeys":["A"]}],"templateKeys":["B"]});
    assert!(source_plan(&conflict).is_err());
    let duplicate = json!({"assignments":[{"assetId":"first","templateKeys":["A"]},{"assetId":"first","templateKeys":["B"]}]});
    assert!(source_plan(&duplicate).is_err());
}

fn template_keys(value: &Value) -> Result<Vec<&str>, String> {
    let rows = value
        .as_array()
        .filter(|rows| (1..=100).contains(&rows.len()))
        .ok_or("请选择屏幕模板")?;
    let mut seen = HashSet::new();
    rows.iter()
        .map(|value| {
            let key = value
                .as_str()
                .filter(|key| !key.is_empty())
                .ok_or("屏幕模板无效")?;
            if !seen.insert(key) {
                return Err("同一段视频的屏幕模板重复".into());
            }
            Ok(key)
        })
        .collect()
}

impl Job {
    pub(super) fn load(
        backend: &Backend,
        root: &Path,
        project: &str,
        project_root: &Path,
        input: &Value,
    ) -> Result<Self, String> {
        if input.get("outputDirectory").is_some() {
            return Err("先在项目内生成，再用「保存成品」选择目标目录".into());
        }
        let plan = source_plan(input)?;
        let width = input
            .get("maxWidth")
            .map_or(Some(0), Value::as_u64)
            .filter(|width| matches!(*width, 0 | 1920 | 2560 | 3840))
            .ok_or("输出宽度无效")? as u32;
        let strength = input["realismStrength"]
            .as_u64()
            .filter(|strength| *strength <= 100)
            .ok_or("实拍强度无效")? as u8;
        let realism = input["realismEnabled"].as_bool().ok_or("实拍选项无效")?;
        let mut templates = BTreeMap::new();
        let mut sources = Vec::with_capacity(plan.len());
        for (id, keys) in plan {
            for &key in &keys {
                if !templates.contains_key(key) {
                    let saved = template(root, key)?;
                    if saved.info["template_type"] != "screen" {
                        return Err("视频套模板请选择屏幕模板".into());
                    }
                    templates.insert(key.to_owned(), saved);
                }
            }
            sources.push((
                Asset::load(backend, project, project_root, id)?,
                keys.into_iter().map(str::to_owned).collect(),
            ));
        }
        Ok(Self {
            sources,
            templates,
            width,
            strength: if realism { strength } else { 0 },
        })
    }

    pub(super) fn total(&self) -> usize {
        self.sources.iter().map(|(_, keys)| keys.len()).sum()
    }
    pub(super) fn keys(&self) -> Vec<String> {
        self.templates.keys().cloned().collect()
    }

    pub(super) fn run(
        self,
        backend: &Backend,
        job: &RunningJob,
        project: &Path,
        visuals: &Path,
        backgrounds: &Path,
        identity: (u64, u64),
        id: &str,
    ) -> Result<(), String> {
        let worker =
            Worker::load(&backend.engine.resources_dir).map_err(|error| error.to_string())?;
        for (asset, keys) in self.sources {
            check_running(backend, job)?;
            verify_output_project(backend, job, project, identity)?;
            let destination = unique_directory(visuals, &asset.name)?;
            let scratch = tempfile::Builder::new()
                .prefix(".embed-video-")
                .tempdir_in(&destination)
                .map_err(|_| "无法创建视频工作目录")?;
            let input = asset.freeze(scratch.path())?;
            let info = worker
                .inspect(input.path(), asset.format)
                .map_err(|error| error.to_string())?;
            let mut seen = BTreeMap::new();
            for key in keys {
                let template = &self.templates[&key];
                check_running(backend, job)?;
                let raw = unchanged(
                    backgrounds,
                    &template.background,
                    MAX_PREVIEW,
                    &template.digest,
                )?;
                let screen = Screen::new(
                    decode(&raw)?,
                    template.points,
                    template.output,
                    self.width,
                    self.strength,
                )?;
                let candidate = tempfile::Builder::new()
                    .suffix(".mp4")
                    .tempfile_in(scratch.path())
                    .map_err(|_| "无法暂存套模板视频")?
                    .into_temp_path();
                worker
                    .encode(
                        input.path(),
                        asset.format,
                        &info,
                        &screen,
                        scratch.path(),
                        &candidate,
                        || check_running(backend, job),
                    )
                    .map_err(|error| error.to_string())?;
                check_running(backend, job)?;
                verify_output_project(backend, job, project, identity)?;
                let base = safe_name(template.info["name"].as_str().unwrap_or(&key));
                let counter = seen.entry(base.to_lowercase()).or_insert(0usize);
                *counter += 1;
                let label = if *counter == 1 {
                    base
                } else {
                    format!("{base}_{}", *counter)
                };
                let output = unique_directory(&destination, &label)?;
                let filename = format!("{}.mp4", asset.name);
                let file = output.join(&filename);
                candidate
                    .persist_noclobber(&file)
                    .map_err(|_| "视频成品保存失败")?;
                let proof = super::prove_video_file(&file)?;
                let relative = file
                    .strip_prefix(project)
                    .map_err(|_| "视频成品不属于当前项目")?
                    .to_string_lossy()
                    .replace('\\', "/");
                let mut row = job.row.lock().map_err(|_| "视频任务状态不可用")?;
                let results = row["results"].as_array_mut().ok_or("视频任务状态不可用")?;
                let index = results.len();
                results.push(json!({"id":Uuid::new_v4(),"groupId":asset.id,"templateKey":key,"artifactId":format!("rongjing::{id}:{index}"),
                    "imagePath":relative,"kind":"video","sourceKey":asset.id,"sourceName":asset.name,"sourceProof":proof,"publishRel":format!("{label}/{filename}"),
                    "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
                row["completed"] = json!(index + 1);
            }
        }
        Ok(())
    }
}
