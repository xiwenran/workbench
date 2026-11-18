use crate::{get, next_request, patch, post, set_markup, set_text, thread_id, transcript::escape};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashMap, fmt::Write};

mod shots;

const LIST: u32 = 19;
const DETAIL: u32 = 20;
const TITLE: u32 = 21;
const NOTICE: u32 = 22;

#[derive(Default)]
struct VideoPage {
    opened: bool,
    project: Option<String>,
    videos: Vec<Value>,
    selected: Option<String>,
    latest_request: Option<u32>,
    pending: HashMap<u32, Option<String>>,
    draft_id: Option<String>,
    mutation: Option<Mutation>,
    shot_source: Option<shots::Source>,
    preview_running: bool,
}

struct Mutation {
    request: u32,
    project: String,
    video: String,
    expected_status: u32,
    refresh_on_error: bool,
}

thread_local! { static PAGE: RefCell<VideoPage> = RefCell::new(VideoPage::default()); }

pub(super) fn workspace(value: &Value) {
    let row = &value["businessWorkspaces"]["video"];
    let project = row["id"]
        .as_str()
        .filter(|id| thread_id(id) && row["status"] != "missing");
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.project.as_deref() != project {
            page.project = project.map(str::to_owned);
            page.selected = None;
            page.draft_id = None;
            page.shot_source = None;
            page.videos.clear();
            page.latest_request = None;
            if page.opened {
                page.load();
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn open_video() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        page.opened = true;
        page.load();
    });
}

#[no_mangle]
pub unsafe extern "C" fn select_video(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(id) = std::str::from_utf8(&bytes) else {
        return;
    };
    PAGE.with(|page| page.borrow_mut().select(id));
}

#[no_mangle]
pub unsafe extern "C" fn start_video_draft(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(id) = std::str::from_utf8(&bytes) else {
        return;
    };
    if !thread_id(id) {
        return;
    }
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.project.is_none() || page.mutation.is_some() {
            return;
        }
        page.latest_request = None;
        page.selected = None;
        page.shot_source = None;
        page.draft_id = Some(id.to_owned());
        page.render_list();
        text(TITLE, "新建视频");
        text(NOTICE, "");
        let defaults = json!({"template":"handdraw","ratio":"16:9","targetSeconds":60,"audience":"关注 AI 实践的普通读者"});
        markup(DETAIL, &format!("<section class=\"video-record\">{}</section>", settings_form(&defaults, None)));
    });
}

#[no_mangle]
pub unsafe extern "C" fn save_video_settings(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(Value::Object(mut input)) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let Some(project) = page.project.clone() else {
            return;
        };
        if page.mutation.is_some() {
            return;
        }
        let creating = page.draft_id.is_some();
        let Some(video) = page.draft_id.clone().or_else(|| page.selected.clone()) else {
            return;
        };
        input.insert("projectId".into(), json!(project));
        let path = if creating {
            input.insert("submissionId".into(), json!(video));
            let selected = |field| input.get(field).and_then(Value::as_str);
            if selected("template") == Some("handdraw") && selected("ratio") == Some("16:9") {
                input.insert("handdrawPreset".into(), json!("xili-notes-v1"));
            }
            "/api/videos".to_owned()
        } else {
            let Some(revision) = input
                .get("revision")
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<u64>().ok())
            else {
                return;
            };
            input.insert("revision".into(), json!(revision));
            format!("/api/videos/{video}")
        };
        let body = Value::Object(input).to_string();
        let submit = if creating { post } else { patch };
        let request = next_request();
        page.latest_request = None;
        page.mutation = Some(Mutation {
            request,
            project,
            video,
            expected_status: if creating { 201 } else { 200 },
            refresh_on_error: false,
        });
        text(NOTICE, "正在保存…");
        submit(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    });
}

#[no_mangle]
pub unsafe extern "C" fn begin_video_import(ptr: *mut u8, len: usize, captions: u32) -> u32 {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(scope) = serde_json::from_slice::<Value>(&bytes) else {
        return 0;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let (Some(project), Some(video)) = (page.project.clone(), page.selected.clone()) else {
            return 0;
        };
        if page.mutation.is_some()
            || page.draft_id.is_some()
            || scope["projectId"] != project
            || scope["id"] != video
        {
            return 0;
        }
        let request = next_request();
        page.latest_request = None;
        page.mutation = Some(Mutation {
            request,
            project,
            video,
            expected_status: if captions == 1 { 200 } else { 201 },
            refresh_on_error: false,
        });
        text(NOTICE, "正在导入…");
        request
    })
}

#[no_mangle]
pub unsafe extern "C" fn start_video_render(ptr: *mut u8, len: usize, action: u32) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(revision) = serde_json::from_slice::<u64>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let (Some(project), Some(video)) = (page.project.clone(), page.selected.clone()) else {
            return;
        };
        if page.mutation.is_some() || page.preview_running || revision == 0 {
            return;
        }
        let (command, message) = match action {
            0 => ("preview", "正在提交短样…"),
            1 => ("approve", "正在确认短样…"),
            2 => ("render", "正在提交整片…"),
            _ => return,
        };
        let path = format!("/api/videos/{video}/{command}");
        let body = json!({"projectId":project,"revision":revision}).to_string();
        let request = next_request();
        page.latest_request = None;
        page.mutation = Some(Mutation {
            request,
            project,
            video,
            expected_status: 200,
            refresh_on_error: true,
        });
        text(NOTICE, message);
        post(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    });
}

#[no_mangle]
pub extern "C" fn poll_video_preview() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let (Some(project), Some(id)) = (page.project.clone(), page.selected.clone()) else {
            return;
        };
        let reading = page
            .latest_request
            .is_some_and(|id| page.pending.contains_key(&id));
        if page.preview_running && page.mutation.is_none() && !reading {
            page.request(format!("/api/videos/{id}?projectId={project}"), Some(id));
        }
    })
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page
            .mutation
            .as_ref()
            .is_some_and(|pending| pending.request == request)
        {
            page.finish_mutation(status, value);
            return true;
        }
        let Some(selected) = page.pending.remove(&request) else {
            return false;
        };
        if page.latest_request != Some(request) {
            return true;
        }
        let Some(value) = value.filter(|_| status == 200) else {
            text(
                NOTICE,
                value
                    .and_then(|value| value["error"].as_str())
                    .unwrap_or("视频暂时无法读取"),
            );
            markup(DETAIL, "");
            return true;
        };
        let Some(project) = page.project.clone() else {
            return true;
        };
        if let Some(id) = selected {
            if value["projectId"] == project && value["id"] == id {
                page.show(value, &project, &id);
            } else {
                text(NOTICE, "视频所属项目已变化");
                markup(DETAIL, "");
            }
            return true;
        }
        page.videos = items(value, "videos")
            .iter()
            .filter(|video| {
                video["projectId"] == project && video["id"].as_str().is_some_and(thread_id)
            })
            .cloned()
            .collect();
        let broken = items(value, "unreadableIds").len();
        if broken > 0 {
            text(NOTICE, &format!("{broken} 条视频记录无法读取"));
        } else {
            text(NOTICE, "");
        }
        let chosen = page
            .selected
            .clone()
            .filter(|id| page.videos.iter().any(|row| row["id"] == *id))
            .or_else(|| {
                page.videos
                    .first()
                    .and_then(|row| row["id"].as_str().map(str::to_owned))
            });
        if let Some(id) = chosen {
            page.select(&id);
        } else {
            page.selected = None;
            page.render_list();
            markup(DETAIL, "<p class=\"empty-sessions\">还没有视频记录</p>");
        }
        true
    })
}

impl VideoPage {
    fn finish_mutation(&mut self, status: u32, value: Option<&Value>) {
        let Some(pending) = self.mutation.take() else {
            return;
        };
        if self.project.as_deref() != Some(&pending.project) {
            self.load();
            return;
        }
        let Some(saved) = value.filter(|saved| {
            status == pending.expected_status
                && saved["id"] == pending.video
                && saved["projectId"] == pending.project
        }) else {
            text(
                NOTICE,
                value
                    .and_then(|value| value["error"].as_str())
                    .unwrap_or("未收到保存确认，可以重试"),
            );
            if pending.refresh_on_error {
                self.request(
                    format!(
                        "/api/videos/{}?projectId={}",
                        pending.video, pending.project
                    ),
                    Some(pending.video),
                );
            }
            return;
        };
        self.draft_id = None;
        self.selected = Some(pending.video.clone());
        self.videos.retain(|row| row["id"] != pending.video);
        self.videos.insert(0, saved.clone());
        self.render_list();
        self.show(saved, &pending.project, &pending.video);
        text(
            NOTICE,
            match saved["status"].as_str() {
                Some("approved") => "短样已确认",
                Some("rendering") => running_label(saved),
                _ => "已保存",
            },
        );
    }

    fn show(&mut self, saved: &Value, project: &str, id: &str) {
        let was_running = self.preview_running;
        self.preview_running = saved["status"] == "rendering";
        if was_running && !self.preview_running {
            let finished = if saved["status"] == "complete" {
                "整片已导出"
            } else {
                "短样已生成"
            };
            text(NOTICE, saved["error"].as_str().unwrap_or(finished));
        } else if self.preview_running {
            text(NOTICE, running_label(saved));
        }
        self.shot_source = shots::Source::load(saved);
        text(TITLE, saved["title"].as_str().unwrap_or("视频制作"));
        markup(
            DETAIL,
            &render(saved, project, id, self.shot_source.is_some()),
        );
    }

    fn load(&mut self) {
        if self.mutation.is_some() || self.draft_id.is_some() {
            return;
        }
        text(TITLE, "视频制作");
        markup(LIST, "");
        markup(DETAIL, "");
        if let Some(project) = self.project.clone() {
            text(NOTICE, "正在读取视频记录…");
            self.request(format!("/api/videos/workspace?projectId={project}"), None);
        } else {
            text(NOTICE, "视频工作区暂不可用");
        }
    }

    fn select(&mut self, id: &str) {
        let Some(project) = self.project.clone() else {
            return;
        };
        if self.mutation.is_some()
            || !thread_id(id)
            || !self.videos.iter().any(|row| row["id"] == id)
        {
            return;
        }
        self.selected = Some(id.to_owned());
        self.preview_running = false;
        self.draft_id = None;
        self.shot_source = None;
        self.render_list();
        text(TITLE, "视频制作");
        markup(DETAIL, "<p role=\"status\">正在打开视频…</p>");
        self.request(
            format!("/api/videos/{id}?projectId={project}"),
            Some(id.to_owned()),
        );
    }

    fn request(&mut self, path: String, selected: Option<String>) {
        let request = next_request();
        self.latest_request = Some(request);
        self.pending.insert(request, selected);
        unsafe { get(path.as_ptr(), path.len(), request) };
    }

    fn render_list(&self) {
        let mut html = String::new();
        for video in &self.videos {
            let Some(id) = video["id"].as_str() else {
                continue;
            };
            let title = escape(video["title"].as_str().unwrap_or("未命名视频"));
            let selected = self.selected.as_deref() == Some(id);
            let _ = write!(html, "<button class=\"session-item\" type=\"button\" data-video-id=\"{id}\" aria-current=\"{selected}\">{title}</button>");
        }
        markup(LIST, &html);
    }
}

fn render(saved: &Value, project: &str, id: &str, edit_shots: bool) -> String {
    let base = format!("/api/videos/{id}");
    let query = format!("?projectId={project}");
    let mut html = String::new();
    if saved["template"] == "material" {
        preview_controls(saved, &mut html);
    }
    let outputs = items(saved, "outputs");
    if let Some(index) = outputs.len().checked_sub(1) {
        let path = format!("{base}/output/{index}");
        let label = if outputs[index]["kind"] == "final" {
            "成片"
        } else {
            "短样"
        };
        let _ = write!(html, "<section class=\"video-record\"><h2>{label}</h2><video aria-label=\"{label}\" controls preload=\"metadata\" poster=\"{path}/cover{query}\" src=\"{path}/video{query}\"></video><p><a download href=\"{path}/video{query}\">下载视频</a><a download href=\"{path}/subtitles{query}\">下载字幕</a></p>");
        if index > 0 {
            html.push_str("<details><summary>历史导出</summary><ul>");
            for (index, output) in outputs[..index].iter().enumerate().rev() {
                let kind = if output["kind"] == "final" {
                    "成片"
                } else {
                    "短样"
                };
                let created = escape(output["createdAt"].as_str().unwrap_or(""));
                let path = format!("{base}/output/{index}");
                let _ = write!(html, "<li>{kind} {created} <a href=\"{path}/video{query}\" download>下载视频</a><a href=\"{path}/subtitles{query}\" download>下载字幕</a></li>");
            }
            html.push_str("</ul></details>");
        }
        html.push_str("</section>");
    }
    if let Some(brief) = saved["brief"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
    {
        let _ = write!(
            html,
            "<section class=\"video-record\"><h2>创作说明</h2><p>{}</p></section>",
            escape(brief)
        );
    }
    if edit_shots {
        html.push_str(&shots::render(saved, &base, &query));
    }
    for (key, label, body_key) in [("shots", "分镜", "narration"), ("captions", "字幕", "text")]
    {
        if key == "shots" && edit_shots {
            continue;
        }
        let entries = items(saved, key);
        if entries.is_empty() {
            continue;
        }
        let _ = write!(
            html,
            "<details class=\"video-record\"><summary>{label} · {}</summary><ol>",
            entries.len()
        );
        for entry in entries {
            let body = escape(entry[body_key].as_str().unwrap_or(""));
            let title = escape(entry["title"].as_str().unwrap_or(""));
            if key == "captions" {
                if let (Some(start), Some(end)) = (entry["start"].as_f64(), entry["end"].as_f64()) {
                    let _ = write!(
                        html,
                        "<li><span class=\"video-cue\">{start:.3}–{end:.3} 秒</span> {body}</li>"
                    );
                    continue;
                }
            }
            let _ = write!(html, "<li><strong>{title}</strong> {body}</li>");
        }
        html.push_str("</ol></details>");
    }
    let voice = saved["audioAssetId"].as_str().filter(|id| thread_id(id));
    let music = saved["music"]["assetId"]
        .as_str()
        .filter(|id| thread_id(id));
    let references: Vec<_> = items(saved, "referenceAssetIds")
        .iter()
        .filter_map(Value::as_str)
        .filter(|id| thread_id(id))
        .collect();
    let images: Vec<_> = items(saved, "assets")
        .iter()
        .filter(|asset| asset["kind"] == "image")
        .filter_map(|asset| asset["id"].as_str())
        .filter(|id| {
            thread_id(id)
                && !references.contains(id)
                && saved["drawingStyle"]["hand"]["assetId"] != *id
        })
        .collect();
    if voice.is_some() || music.is_some() || !references.is_empty() || !images.is_empty() {
        html.push_str("<details class=\"video-record\"><summary>素材</summary>");
        for (id, label) in [(voice, "旁白"), (music, "配乐")] {
            if let Some(id) = id {
                let _ = write!(html, "<figure><figcaption>{label}</figcaption><audio aria-label=\"{label}\" controls preload=\"none\" src=\"{base}/media/{id}{query}\"></audio></figure>");
            }
        }
        for (ids, label) in [(references, "参考图"), (images, "图片")] {
            if ids.is_empty() {
                continue;
            }
            let _ = write!(
                html,
                "<figure><figcaption>{label}</figcaption><div class=\"video-references\">"
            );
            for (index, id) in ids.iter().enumerate() {
                let src = format!("{base}/media/{id}{query}");
                let _ = write!(html, "<a href=\"{src}\" download><img loading=\"lazy\" alt=\"{label} {}\" src=\"{src}\"></a>", index + 1);
            }
            html.push_str("</div></figure>");
        }
        html.push_str("</details>");
    }
    if html.is_empty() {
        html.push_str("<p class=\"empty-sessions\">这条视频还没有保存的分镜、素材或成片</p>");
    }
    if let Some(revision) = saved["revision"].as_u64() {
        let _ = write!(
            html,
            "<details class=\"video-record\"><summary>项目设置</summary>{}</details>",
            settings_form(saved, Some(revision))
        );
        let _ = write!(html, "<section class=\"video-record\"><h2>导入素材</h2><form class=\"video-import\" data-video-import=\"assets\" data-id=\"{id}\" data-project-id=\"{project}\" data-revision=\"{revision}\"><label>用途<select name=\"role\"><option value=\"reference\">参考图</option><option value=\"image\">图片</option><option value=\"voice\">旁白</option>");
        if matches!(saved["template"].as_str(), Some("handdraw" | "material")) {
            html.push_str("<option value=\"music\">配乐</option>");
        }
        let _ = write!(html, "</select></label><label>文件<input type=\"file\" name=\"file\" accept=\".png,.jpg,.jpeg,.webp,.wav,.mp3,.m4a,.aac,.ogg\" required></label><button type=\"submit\">导入素材</button></form><form class=\"video-import\" data-video-import=\"captions\" data-id=\"{id}\" data-project-id=\"{project}\" data-revision=\"{revision}\"><label>SRT 字幕<input type=\"file\" name=\"file\" accept=\".srt\" required></label><button type=\"submit\">导入字幕</button></form></section>");
    }
    html
}

fn running_label(saved: &Value) -> &'static str {
    let output = items(saved, "jobs")
        .iter()
        .rev()
        .find(|job| job["kind"] == "render" && job["state"] == "running");
    if output.is_some_and(|job| job["outputKind"] == "final") {
        "正在导出整片…"
    } else {
        "正在生成短样…"
    }
}

fn preview_controls(saved: &Value, html: &mut String) {
    let shots = items(saved, "shots");
    let available = !shots.is_empty()
        && shots.iter().all(|shot| {
            matches!(
                shot["material"]["layout"].as_str().unwrap_or("media"),
                "media" | "focus" | "compare"
            ) && (shot["material"]["transition"].is_null()
                || shot["material"]["transition"]["type"] == "cut")
        });
    let running = saved["status"] == "rendering";
    if !available && !running {
        return;
    }
    html.push_str("<section class=\"video-record\"><h2>制作视频</h2>");
    if running {
        let _ = write!(html, "<p role=\"status\">{}</p>", running_label(saved));
    } else if let Some(revision) = saved["revision"].as_u64() {
        let ready = saved["audioAssetId"].is_string()
            && !items(saved, "captions").is_empty()
            && shots
                .iter()
                .all(|shot| shot["imageAssetId"].is_string() && shot["seconds"].is_number());
        let disabled = if ready { "" } else { " disabled" };
        if !ready {
            html.push_str("<p>为每段分镜选图并填写时长，再导入旁白和字幕。</p>");
        }
        let _ = write!(
            html,
            "<button type=\"button\" data-video-preview=\"{revision}\"{disabled}>生成短样</button>"
        );
        let preview = items(saved, "outputs")
            .iter()
            .rev()
            .find(|entry| entry["kind"] == "preview" && entry["revision"] == revision);
        if ready && saved["status"] != "planned" && preview.is_some() {
            let approved = saved["approval"]["revision"] == revision
                && preview.is_some_and(|output| {
                    saved["approval"]["fingerprint"] == output["fingerprint"]
                });
            if approved {
                let _ = write!(
                    html,
                    " <button type=\"button\" data-video-final=\"{revision}\">导出整片</button>"
                );
            } else {
                let _ = write!(
                    html,
                    " <button type=\"button\" data-video-approve=\"{revision}\">确认短样</button>"
                );
            }
        }
    }
    if let Some(error) = saved["error"].as_str() {
        let _ = write!(html, "<p role=\"status\">{}</p>", escape(error));
    }
    html.push_str("</section>");
}

fn settings_form(saved: &Value, revision: Option<u64>) -> String {
    let mut form = String::from("<form class=\"video-settings\" data-video-settings>");
    if let Some(revision) = revision {
        let _ = write!(
            form,
            "<input type=\"hidden\" name=\"revision\" value=\"{revision}\">"
        );
    }
    for (key, label, length) in [("title", "标题", 200), ("audience", "受众", 500)] {
        let value = escape(saved[key].as_str().unwrap_or(""));
        let _ = write!(form, "<label>{label}<input name=\"{key}\" value=\"{value}\" maxlength=\"{length}\" required></label>");
    }
    let brief = escape(saved["brief"].as_str().unwrap_or(""));
    let _ = write!(form, "<label>创作说明<textarea name=\"brief\" maxlength=\"20000\" rows=\"3\">{brief}</textarea></label><div class=\"video-settings-fields\"><label>模板<select name=\"template\">");
    for (id, name) in [
        ("handdraw", "手绘讲解"),
        ("material", "动效讲解"),
        ("characters", "草地牛＋噜噜"),
    ] {
        if id == "characters" && saved["template"] != id {
            continue;
        }
        let selected = if saved["template"] == id {
            " selected"
        } else {
            ""
        };
        let _ = write!(form, "<option value=\"{id}\"{selected}>{name}</option>");
    }
    form.push_str("</select></label><label>画幅<select name=\"ratio\">");
    for ratio in ["16:9", "9:16"] {
        let selected = if saved["ratio"] == ratio {
            " selected"
        } else {
            ""
        };
        let _ = write!(form, "<option value=\"{ratio}\"{selected}>{ratio}</option>");
    }
    let target = saved["targetSeconds"].as_f64().unwrap_or(60.0);
    let label = if revision.is_some() {
        "保存设置"
    } else {
        "新建视频"
    };
    let _ = write!(form, "</select></label><label>目标时长（秒）<input name=\"targetSeconds\" type=\"number\" value=\"{target}\" min=\"10\" max=\"1800\" step=\"any\" required></label></div><button type=\"submit\">{label}</button></form>");
    form
}

fn items<'a>(saved: &'a Value, key: &str) -> &'a [Value] {
    saved[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(element: u32, value: &str) {
    unsafe { set_text(element, value.as_ptr(), value.len()) };
}

fn markup(element: u32, value: &str) {
    unsafe { set_markup(element, value.as_ptr(), value.len()) };
}
