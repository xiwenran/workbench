use super::*;

pub(super) struct Source {
    revision: u64,
    rows: HashMap<String, Value>,
}

impl Source {
    pub(super) fn load(saved: &Value) -> Option<Self> {
        let revision = saved["revision"].as_u64()?;
        let list = saved.get("shots").and_then(Value::as_array);
        if saved.get("shots").is_some() && list.is_none() {
            return None;
        }
        let mut rows = HashMap::new();
        for shot in list.into_iter().flatten() {
            let id = shot["id"].as_str().filter(|id| thread_id(id))?;
            if rows.insert(id.to_owned(), shot.clone()).is_some() {
                return None;
            }
        }
        Some(Self { revision, rows })
    }

    fn assemble(&self, edits: &[Value]) -> Option<Vec<Value>> {
        edits
            .iter()
            .map(|edit| {
                let id = edit["id"].as_str().filter(|id| thread_id(id))?;
                let mut row = self
                    .rows
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| json!({"id":id}));
                let target = row.as_object_mut()?;
                for key in ["narration", "imagePrompt"] {
                    target.insert(key.into(), json!(edit[key].as_str()?));
                }
                for key in ["title", "imageAssetId", "seconds"] {
                    let text = edit[key].as_str()?;
                    if text.trim().is_empty() {
                        target.remove(key);
                    } else if key == "seconds" {
                        let seconds = text
                            .parse::<f64>()
                            .ok()
                            .filter(|seconds| seconds.is_finite())?;
                        target.insert(key.into(), json!(seconds));
                    } else {
                        target.insert(key.into(), json!(text));
                    }
                }
                Some(row)
            })
            .collect()
    }
}

#[no_mangle]
pub unsafe extern "C" fn save_video_shots(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let (Some(project), Some(video), Some(source), Some(rows)) = (
            page.project.clone(),
            page.selected.clone(),
            page.shot_source.as_ref(),
            data["shots"].as_array(),
        ) else {
            return;
        };
        if page.mutation.is_some()
            || data["revision"].as_u64() != Some(source.revision)
            || rows.len() > 500
        {
            return;
        }
        let Some(shots) = source.assemble(rows) else {
            text(NOTICE, "请核对分镜内容和时长");
            return;
        };
        let body =
            json!({"projectId":project,"revision":source.revision,"shots":shots}).to_string();
        let path = format!("/api/videos/{video}");
        let request = next_request();
        page.latest_request = None;
        page.mutation = Some(Mutation {
            request,
            project,
            video,
            expected_status: 200,
            refresh_on_error: false,
        });
        text(NOTICE, "正在保存分镜…");
        patch(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    });
}

pub(super) fn render(saved: &Value, base: &str, query: &str) -> String {
    let mut html = String::new();
    let revision = saved["revision"].as_u64().unwrap_or_default();
    let assets: Vec<_> = items(saved, "assets")
        .iter()
        .filter(|asset| asset["kind"] == "image")
        .filter_map(|asset| asset["id"].as_str().filter(|id| thread_id(id)))
        .collect();
    let _ = write!(html, "<details class=\"video-record\" data-video-shots><summary>分镜 · {}</summary><form class=\"video-settings\" data-shot-form data-revision=\"{revision}\"><div data-shot-list>", items(saved, "shots").len());
    for (index, shot) in items(saved, "shots").iter().enumerate() {
        html.push_str(&row(shot, index + 1, &assets, base, query));
    }
    let template = row(&Value::Null, 0, &assets, base, query);
    let _ = write!(html, "</div><template data-shot-template>{template}</template><div class=\"video-shot-actions\"><button type=\"button\" data-add-video-shot>添加分镜</button><button type=\"submit\">保存分镜修改</button></div></form></details>");
    html
}

fn row(shot: &Value, index: usize, assets: &[&str], base: &str, query: &str) -> String {
    let id = shot["id"].as_str().unwrap_or("");
    let image = shot["imageAssetId"]
        .as_str()
        .filter(|id| assets.contains(id));
    let mut html = format!("<fieldset class=\"video-shot-editor\" data-shot-id=\"{id}\"><legend data-shot-number>第 {index} 段</legend>");
    if let Some(asset) = image {
        let _ = write!(
            html,
            "<img src=\"{base}/media/{asset}{query}\" alt=\"当前画面\" loading=\"lazy\">"
        );
    }
    let title = escape(shot["title"].as_str().unwrap_or(""));
    let narration = escape(shot["narration"].as_str().unwrap_or(""));
    let prompt = escape(shot["imagePrompt"].as_str().unwrap_or(""));
    let seconds = shot["seconds"]
        .as_f64()
        .map(|value| value.to_string())
        .unwrap_or_default();
    let _ = write!(html, "<label>标题<input name=\"title\" maxlength=\"20\" value=\"{title}\"></label><label>旁白<textarea name=\"narration\" rows=\"3\" maxlength=\"5000\" required>{narration}</textarea></label><label>画面描述<textarea name=\"imagePrompt\" rows=\"3\" maxlength=\"5000\" required>{prompt}</textarea></label><label>时长（秒，可选）<input name=\"seconds\" type=\"number\" min=\"0.001\" max=\"600\" step=\"any\" value=\"{seconds}\"></label><label>选择已有画面<select name=\"imageAssetId\"><option value=\"\">未选择</option>");
    for (index, asset) in assets.iter().enumerate() {
        let checked = if image == Some(*asset) {
            " selected"
        } else {
            ""
        };
        let _ = write!(
            html,
            "<option value=\"{asset}\"{checked}>图片 {}</option>",
            index + 1
        );
    }
    html.push_str("</select></label></fieldset>");
    html
}
