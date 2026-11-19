use super::{
    check_running, decode, music, project_root, safe_name, source_directory,
    template, unchanged, unique_directory, verify_output_project, Backend, RunningJob, Template,
    MAX_PREVIEW,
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
        Worker::load(backend.engine.runtime.resources()).map_err(|error| error.to_string())?;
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
    sources: Vec<Asset>,
    templates: Vec<(String, Template)>,
    width: u32,
    strength: u8,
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
        let ids = input["assetIds"]
            .as_array()
            .filter(|rows| (1..=100).contains(&rows.len()))
            .ok_or("请选择原视频")?;
        let keys = input["templateKeys"]
            .as_array()
            .filter(|rows| (1..=100).contains(&rows.len()))
            .ok_or("请选择屏幕模板")?;
        if ids.len() * keys.len() > 100 {
            return Err("一次最多导出 100 个套图视频".into());
        }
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
        let mut unique = HashSet::new();
        let sources = ids
            .iter()
            .map(|value| {
                let id = value.as_str().ok_or("视频素材标识无效")?;
                if !unique.insert(id) {
                    return Err("视频素材重复".into());
                }
                Asset::load(backend, project, project_root, id)
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut unique = HashSet::new();
        let templates = keys
            .iter()
            .map(|value| {
                let key = value.as_str().ok_or("屏幕模板无效")?;
                if !unique.insert(key) {
                    return Err("屏幕模板重复".into());
                }
                let saved = template(root, key)?;
                if saved.info["template_type"] != "screen" {
                    return Err("视频套模板请选择屏幕模板".into());
                }
                Ok((key.to_owned(), saved))
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Self {
            sources,
            templates,
            width,
            strength: if realism { strength } else { 0 },
        })
    }

    pub(super) fn total(&self) -> usize {
        self.sources.len() * self.templates.len()
    }
    pub(super) fn keys(&self) -> Vec<String> {
        self.templates.iter().map(|(key, _)| key.clone()).collect()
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
            Worker::load(backend.engine.runtime.resources()).map_err(|error| error.to_string())?;
        for asset in self.sources {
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
            for (key, template) in &self.templates {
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
                let base = safe_name(template.info["name"].as_str().unwrap_or(key));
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
                let relative = file
                    .strip_prefix(project)
                    .map_err(|_| "视频成品不属于当前项目")?
                    .to_string_lossy()
                    .replace('\\', "/");
                let mut row = job.row.lock().map_err(|_| "视频任务状态不可用")?;
                let results = row["results"].as_array_mut().ok_or("视频任务状态不可用")?;
                let index = results.len();
                results.push(json!({"id":Uuid::new_v4(),"groupId":asset.id,"templateKey":key,"artifactId":format!("rongjing::{id}:{index}"),
                    "imagePath":relative,"kind":"video","sourceKey":asset.id,"sourceName":asset.name,"publishRel":format!("{label}/{filename}"),
                    "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
                row["completed"] = json!(index + 1);
            }
        }
        Ok(())
    }
}
