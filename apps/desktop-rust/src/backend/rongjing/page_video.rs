use super::{
    check_running, decode, inspect, read_file, safe_name, source_path, template, unchanged,
    unique_directory, verify_output_project, Backend, Group, RunningJob, Source, Template,
    MAX_INPUT, MAX_PREVIEW,
};
use crate::media::{
    self,
    video::pages::{Encoder, Soundtrack, Timeline},
    Fit, Surface,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    path::Path,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(super) struct Job {
    groups: Vec<Group>,
    templates: BTreeMap<String, Template>,
    timeline: Timeline,
    width: u32,
    strength: u8,
    music: super::music::Playlist,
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
        let music = super::music::Playlist::load(root, input)?;
        let number = |key: &str, min: f64, max: f64| {
            input[key]
                .as_f64()
                .filter(|n| (min..=max).contains(n))
                .ok_or_else(|| format!("翻页参数 {key} 超出范围"))
        };
        let hold = number("holdSeconds", 0.1, 60.0)?;
        let turn = number("turnSeconds", 0.1, 5.0)?;
        let fps = input["fps"]
            .as_u64()
            .filter(|n| (1..=60).contains(n))
            .ok_or("翻页帧率须为 1 至 60")? as u32;
        let mirror = match input["direction"].as_str() {
            Some("right_to_left") => false,
            Some("left_to_right") => true,
            _ => return Err("请选择翻页方向".into()),
        };
        let width = input
            .get("maxWidth")
            .map_or(Some(0), Value::as_u64)
            .filter(|w| matches!(*w, 0 | 1920 | 2560 | 3840))
            .ok_or("翻页输出宽度无效")? as u32;
        let strength = input["realismStrength"]
            .as_u64()
            .filter(|n| *n <= 100)
            .ok_or("实拍强度无效")? as u8;
        let realism = input["realismEnabled"].as_bool().ok_or("实拍选项无效")?;
        let plans = input["groups"]
            .as_array()
            .filter(|rows| (1..=100).contains(&rows.len()))
            .ok_or("请选择页面分组")?;
        let mut groups = Vec::new();
        let mut templates = BTreeMap::new();
        let mut group_ids = HashSet::new();
        let mut result_count = 0;
        for group in plans {
            let id = group["id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 256)
                .ok_or("页面分组标识无效")?;
            if !group_ids.insert(id) {
                return Err("页面分组重复".into());
            }
            let pages = group["sources"]
                .as_array()
                .filter(|items| (1..=200).contains(&items.len()))
                .ok_or("每组请选择 1 到 200 张页面")?;
            if pages.len() as f64 * (hold + turn) > 7200.0 {
                return Err("单个翻页视频预计超过两小时".into());
            }
            let chosen = group["templateKeys"]
                .as_array()
                .filter(|items| (1..=100).contains(&items.len()))
                .ok_or("请选择屏幕模板")?;
            result_count += chosen.len();
            if result_count > 100 {
                return Err("一次翻页导出最多生成 100 个视频".into());
            }
            let mut keys = Vec::new();
            for key in chosen {
                let key = key.as_str().ok_or("屏幕模板标识无效")?;
                if keys.iter().any(|prior: &String| prior == key) {
                    return Err("页面组中的屏幕模板重复".into());
                }
                if !templates.contains_key(key) {
                    let saved = template(root, key)?;
                    if saved.info["template_type"] != "screen" {
                        return Err("翻页视频请选择屏幕模板".into());
                    }
                    templates.insert(key.to_owned(), saved);
                }
                keys.push(key.to_owned());
            }
            let inputs = pages
                .iter()
                .map(|page| {
                    let id = page["sourceId"].as_str().ok_or("请先导入翻页图片")?;
                    let (file, root) = source_path(backend, project, project_root, id)?;
                    let bytes = read_file(&root, &file, MAX_INPUT)?;
                    inspect(&bytes)?;
                    Ok(Source {
                        file,
                        root,
                        digest: Sha256::digest(bytes).into(),
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            groups.push(Group {
                id: id.to_owned(),
                name: safe_name(group["name"].as_str().unwrap_or("页面翻页")),
                inputs,
                keys,
            });
        }
        Ok(Self {
            groups,
            templates,
            timeline: Timeline {
                hold,
                turn,
                fps,
                mirror,
            },
            width,
            strength: if realism { strength } else { 0 },
            music,
        })
    }

    pub(super) fn total(&self) -> usize {
        self.groups.iter().map(|group| group.keys.len()).sum()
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
        let encoder =
            Encoder::load(&backend.engine.resources_dir).map_err(|error| error.to_string())?;
        let mut music_workspace: Option<tempfile::TempDir> = None;
        let mut staged_track: Option<(String, tempfile::NamedTempFile)> = None;
        for group in &self.groups {
            check_running(backend, job)?;
            verify_output_project(backend, job, project, identity)?;
            let directory = unique_directory(visuals, &group.name)?;
            let mut names = HashSet::new();
            for key in &group.keys {
                check_running(backend, job)?;
                let template = &self.templates[key];
                let scratch = tempfile::Builder::new()
                    .prefix(".page-video-")
                    .tempdir_in(&directory)
                    .map_err(|_| "无法创建翻页视频暂存目录")?;
                let pending = tempfile::Builder::new()
                    .suffix(".mp4")
                    .tempfile_in(scratch.path())
                    .map_err(|_| "无法创建翻页视频暂存文件")?
                    .into_temp_path();
                let active = || check_running(backend, job);
                let selected = self.music.pick();
                let soundtrack = if let Some(track) = selected {
                    if staged_track.as_ref().is_none_or(|(id, _)| id != &track.id) {
                        drop(staged_track.take());
                        let workspace = match &music_workspace {
                            Some(workspace) => workspace,
                            None => music_workspace.insert(
                                tempfile::tempdir().map_err(|_| "无法创建翻页配乐暂存目录")?,
                            ),
                        };
                        let file = track.stage(workspace.path())?;
                        staged_track = Some((track.id.clone(), file));
                    }
                    let file = &staged_track.as_ref().ok_or("本次配乐暂存失败")?.1;
                    Some(Soundtrack {
                        path: file.path(),
                        format: track.format,
                        volume: self.music.volume,
                    })
                } else {
                    None
                };
                let effect = self.render(
                    &encoder,
                    &pending,
                    group,
                    template,
                    backgrounds,
                    soundtrack,
                    active,
                )?;
                active()?;
                verify_output_project(backend, job, project, identity)?;
                let label = safe_name(template.info["name"].as_str().unwrap_or(key));
                let filename = (1..)
                    .map(|number| {
                        if number == 1 {
                            format!("{label}.mp4")
                        } else {
                            format!("{label}_{number}.mp4")
                        }
                    })
                    .find(|name| names.insert(name.to_lowercase()))
                    .ok_or("翻页成品名称无效")?;
                let file = directory.join(&filename);
                pending
                    .persist_noclobber(&file)
                    .map_err(|_| "翻页视频成品保存失败")?;
                let proof = super::prove_video_file(&file)?;
                let relative = file
                    .strip_prefix(project)
                    .map_err(|_| "成品不属于当前项目")?
                    .to_string_lossy()
                    .replace('\\', "/");
                let mut row = job.row.lock().map_err(|_| "翻页任务状态不可用")?;
                let results = row["results"].as_array_mut().ok_or("翻页任务状态不可用")?;
                let index = results.len();
                results.push(json!({"id":Uuid::new_v4(),"groupId":group.id,"templateKey":key,"artifactId":format!("rongjing::{id}:{index}"),
                    "imagePath":relative,"kind":"video","sourceKey":group.id,"sourceName":group.name,"sourceProof":proof,"publishRel":filename,"pageTurnBackend":effect,
                    "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
                if let Some(track) = selected {
                    results[index]["music"] =
                        json!({"id":track.id,"name":track.name,"volume":self.music.volume});
                }
                row["completed"] = json!(index + 1);
            }
        }
        Ok(())
    }

    fn render(
        &self,
        encoder: &Encoder,
        file: &Path,
        group: &Group,
        template: &Template,
        backgrounds: &Path,
        soundtrack: Option<Soundtrack<'_>>,
        active: impl Fn() -> Result<(), String>,
    ) -> Result<&'static str, String> {
        let background = decode(&unchanged(
            backgrounds,
            &template.background,
            MAX_PREVIEW,
            &template.digest,
        )?)?;
        encoder
            .render(
                file,
                group.inputs.len(),
                &self.timeline,
                soundtrack,
                |index| {
                    let source = &group.inputs[index];
                    let page = decode(&unchanged(
                        &source.root,
                        &source.file,
                        MAX_INPUT,
                        &source.digest,
                    )?)?;
                    media::compose(
                        page,
                        background.clone(),
                        template.points,
                        Fit::Cover,
                        self.width,
                        template.output,
                        self.strength,
                        Surface::Screen,
                    )
                    .map_err(str::to_owned)
                },
                active,
            )
            .map_err(|error| error.to_string())
    }
}

pub(super) fn preview(
    backend: &Backend,
    root: &Path,
    project: &str,
    project_root: &Path,
    input: &Value,
) -> Result<(File, Option<String>, &'static str), String> {
    let keys = input["templateKeys"]
        .as_array()
        .filter(|keys| (1..=100).contains(&keys.len()))
        .ok_or("请选择屏幕模板")?;
    let screen = keys
        .iter()
        .filter_map(Value::as_str)
        .find(|key| {
            template(root, key).is_ok_and(|template| template.info["template_type"] == "screen")
        })
        .ok_or("翻页预览请选择屏幕模板")?;
    let plan = preview_plan(input, screen)?;
    let mut job = Job::load(backend, root, project, project_root, &plan)?;
    job.width = 960;
    let group = &job.groups[0];
    let template = &job.templates[screen];
    let encoder =
        Encoder::load(&backend.engine.resources_dir).map_err(|error| error.to_string())?;
    let output = tempfile::Builder::new()
        .suffix(".mp4")
        .tempfile()
        .map_err(|_| "无法暂存翻页预览")?;
    let scratch = tempfile::tempdir().map_err(|_| "无法创建翻页预览暂存目录")?;
    let selected = job.music.pick();
    let frozen = selected
        .map(|track| track.stage(scratch.path()))
        .transpose()?;
    let soundtrack = selected
        .zip(frozen.as_ref())
        .map(|(track, file)| Soundtrack {
            path: file.path(),
            format: track.format,
            volume: job.music.volume,
        });
    let end = Instant::now() + Duration::from_secs(45);
    let effect = job.render(
        &encoder,
        output.path(),
        group,
        template,
        &root.join("backgrounds"),
        soundtrack,
        || {
            if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
                return Err("工作台正在关闭".into());
            }
            if Instant::now() >= end {
                return Err("快速翻页预览超时".into());
            }
            Ok(())
        },
    )?;
    Ok((
        output.into_file(),
        selected.map(|track| track.name.clone()),
        effect,
    ))
}

fn preview_plan(input: &Value, screen: &str) -> Result<Value, String> {
    let pages = input["sources"]
        .as_array()
        .filter(|sources| sources.len() >= 2)
        .ok_or("预览需要至少两张页面")?;
    Ok(
        json!({"kind":"page-video","groups":[{"id":"preview","name":"翻页预览",
          "sources":&pages[..2],"templateKeys":[screen]}],
        "holdSeconds":0.5,"turnSeconds":0.7,"fps":15,"direction":input["direction"],"maxWidth":0,
        "realismEnabled":input["realismEnabled"],"realismStrength":input["realismStrength"],
        "musicMode":input.get("musicMode").cloned().unwrap_or(json!("none")),
        "musicIds":input.get("musicIds").cloned().unwrap_or(json!([])),
        "musicVolume":input.get("musicVolume").cloned().unwrap_or(json!(35))}),
    )
}

#[cfg(test)]
#[test]
fn rongjing_page_video_quick_preview_uses_two_pages_and_keeps_music_settings() {
    let result = preview_plan(
        &json!({"sources":[{"sourceId":"one"},{"sourceId":"two"},{"sourceId":"three"}],
        "direction":"left_to_right","realismEnabled":true,"realismStrength":65,
        "musicMode":"fixed","musicIds":["track"],"musicVolume":42}),
        "screen",
    )
    .unwrap();
    assert_eq!(
        result["groups"][0]["sources"],
        json!([{"sourceId":"one"},{"sourceId":"two"}])
    );
    assert_eq!(result["groups"][0]["templateKeys"], json!(["screen"]));
    assert_eq!(result["fps"], 15);
    assert_eq!(result["holdSeconds"], 0.5);
    assert_eq!(result["musicIds"], json!(["track"]));
    assert_eq!(result["musicVolume"], 42);
}
