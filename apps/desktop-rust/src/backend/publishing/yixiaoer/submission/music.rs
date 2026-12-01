use super::{address, get_yixiaoer, read_settings_root, response, Backend, Platform, Sender};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::publishing) enum Choice {
    Silent,
    Track { id: String, text: String },
}

#[derive(Serialize)]
pub(in crate::backend::publishing) struct Track {
    id: String,
    pub(in crate::backend::publishing) text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    raw: Option<Value>,
}

impl Track {
    pub(in crate::backend::publishing) fn choice(&self) -> Choice {
        Choice::Track {
            id: self.id.clone(),
            text: self.text.clone(),
        }
    }
}

impl Sender {
    pub(in crate::backend::publishing) fn music(
        &self,
        backend: &Backend,
        approved: Option<&Choice>,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Option<Track>, String> {
        if self.platform != Platform::Douyin {
            if approved.is_some() {
                return Err("此平台无需抖音配乐确认".into());
            }
            return Ok(None);
        }
        let (settings, _) = read_settings_root(&backend.engine.app_data)?;
        let default = &settings["integrations"]["zhifa"]["defaultMusic"];
        resolve(approved, default, |keyword| {
            guard()?;
            self.current(backend)?;
            let mut url = address(&format!("/api/platform-accounts/{}/music", self.account_id))?;
            url.query_pairs_mut().append_pair("keyWord", keyword);
            let response = response(get_yixiaoer(&url, &self.profile.key)?)?;
            guard()?;
            self.current(backend)?;
            catalog(response)
        })
    }
}

fn resolve(
    approved: Option<&Choice>,
    default: &Value,
    search: impl Fn(&str) -> Result<Vec<Track>, String>,
) -> Result<Option<Track>, String> {
    if let Some(choice) = approved {
        return match choice {
            Choice::Silent => Ok(None),
            Choice::Track { id, text } if valid(id, 200) && valid(text, 2000) => search(text)?
                .into_iter()
                .find(|entry| entry.id == *id && entry.text == *text)
                .map(Some)
                .ok_or_else(|| "原确认的抖音配乐已不可用，请重新预览".into()),
            _ => Err("原确认的抖音配乐编号或名称无效".into()),
        };
    }

    if let Some(text) = default["text"].as_str().filter(|text| valid(text, 2000)) {
        let mut results = search(text)?;
        let configured = default["id"].as_str();
        if let Some(index) = results
            .iter()
            .position(|track| configured == Some(track.id.as_str()))
            .or_else(|| results.iter().position(|track| track.text == text))
            .or_else(|| {
                results.iter().position(|track| {
                    track.text.contains(text) || text.contains(track.text.as_str())
                })
            })
        {
            return Ok(Some(results.swap_remove(index)));
        }
    }
    for keyword in ["纯音乐", "轻音乐", "治愈", "热门纯音乐", "热歌"] {
        if let Some(first) = search(keyword)?.into_iter().next() {
            return Ok(Some(first));
        }
    }
    Ok(None)
}

fn catalog(mut result: Value) -> Result<Vec<Track>, String> {
    if result.get("data").is_some() {
        result = result["data"].take();
    }
    let rows = match result {
        Value::Array(rows) => rows,
        mut object => match object.get_mut("dataList").map(Value::take) {
            Some(Value::Array(rows)) => rows,
            _ => return Err("抖音配乐列表无法读取".into()),
        },
    };
    rows.into_iter()
        .map(|mut row| {
            let id = row["yixiaoerId"]
                .as_str()
                .filter(|id| valid(id, 200))
                .ok_or("抖音配乐编号无效")?
                .to_owned();
            let text = row["yixiaoerName"]
                .as_str()
                .filter(|text| valid(text, 2000))
                .ok_or("抖音配乐名称无效")?
                .to_owned();
            let raw = row.get_mut("raw").map(Value::take);
            Ok(Track { id, text, raw })
        })
        .collect()
}

fn valid(text: &str, limit: usize) -> bool {
    !text.trim().is_empty() && text.len() <= limit && !text.chars().any(char::is_control)
}

#[cfg(test)]
#[test]
fn scheduled_douyin_music_keeps_the_track_seen_at_confirmation() {
    use serde_json::json;
    let track = |id: &str| Track {
        id: id.into(),
        text: "原配乐".into(),
        raw: None,
    };
    let chosen = resolve(None, &json!({"id":"fixed","text":"原配乐"}), |query| {
        assert_eq!(query, "原配乐");
        Ok(vec![track("copy"), track("fixed")])
    })
    .unwrap()
    .unwrap()
    .choice();
    assert_eq!(
        chosen,
        Choice::Track {
            id: "fixed".into(),
            text: "原配乐".into()
        }
    );
    assert!(resolve(Some(&chosen), &Value::Null, |query| {
        assert_eq!(query, "原配乐");
        Ok(vec![track("copy")])
    })
    .is_err());
    assert!(resolve(Some(&Choice::Silent), &Value::Null, |_| panic!(
        "approved silence never resolves to a new track"
    ))
    .unwrap()
    .is_none());
    let selected = track("fixed");
    let media = [super::Media {
        key: "image-1".into(),
        size: 100,
        width: 1080,
        height: 1350,
        format: "png",
    }];
    let payload = super::build_payload(
        Platform::Douyin,
        "original",
        None,
        "标题",
        "正文",
        &super::selected_tags(
            Platform::Douyin,
            "标题",
            &["甲", "乙", "丙", "丁", "戊", "己"],
        ),
        &media,
        Some(&selected),
    )
    .unwrap();
    assert_eq!(payload["platforms"], json!(["抖音"]));
    assert_eq!(
        payload["publishArgs"]["platformForms"]["抖音"]["formType"],
        "task"
    );
    let form = &payload["publishArgs"]["accountForms"][0]["contentPublishForm"];
    assert_eq!(form["music"], json!({"id":"fixed","text":"原配乐"}));
    assert_eq!(
        form["description"]
            .as_str()
            .unwrap()
            .matches("<topic ")
            .count(),
        5
    );
}
