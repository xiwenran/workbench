use super::{current_directory, identify, record_write::Record, Dir, Identity};
use crate::workspace::history::writes::existing;
use cap_std::ambient_authority;
use serde_json::{json, Value};
use std::{
    error::Error,
    path::{Path, PathBuf},
};
use tauri::Url;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(crate) const PLATFORMS: &[&str] = &["douyin", "xiaohongshu", "bilibili", "weibo"];
const SNAPSHOT: Record = Record {
    file: "content-radar-topics.json",
    stage: ".content-radar-topics-update",
    limit: 2 * 1024 * 1024,
};
const UNAVAILABLE: &str = "易撰暂未返回可用数据，请稍后手动重试。";

struct Cache {
    root: PathBuf,
    dir: Dir,
    identity: Identity,
}

impl Cache {
    fn open(root: &Path) -> Result<Self, Box<dyn Error>> {
        if dunce::canonicalize(root)? != root {
            return Err("本机热点保存位置已变化".into());
        }
        let dir = Dir::open_ambient_dir(root, ambient_authority())?;
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        let result = Self {
            root: root.into(),
            dir,
            identity,
        };
        result.check()?;
        Ok(result)
    }
    fn check(&self) -> Result<(), Box<dyn Error>> {
        if !current_directory(&self.root, &self.identity) {
            return Err("本机热点保存位置已变化".into());
        }
        Ok(())
    }
}

fn empty() -> Value {
    let empty = || json!({"items":[],"updatedAt":null,"problem":null});
    json!({"version":1,"lastSlot":null,"boards":{"douyin":empty(),"xiaohongshu":empty(),"bilibili":empty(),"weibo":empty()}})
}

fn decode(raw: Option<&[u8]>) -> Result<Value, Box<dyn Error>> {
    let Some(bytes) = raw else {
        return Ok(empty());
    };
    let saved: Value = serde_json::from_slice(bytes).map_err(|_| "本机热点记录格式异常")?;
    let slot = &saved["lastSlot"];
    if saved["version"] != 1
        || saved.get("lastSlot").is_none()
        || !(slot.is_null()
            || slot.as_str().is_some_and(|slot| {
                let (date, hour) = slot.split_once('T').unwrap_or(("", ""));
                date.len() == 10
                    && date.bytes().enumerate().all(|(i, byte)| {
                        if matches!(i, 4 | 7) {
                            byte == b'-'
                        } else {
                            byte.is_ascii_digit()
                        }
                    })
                    && matches!(hour, "08" | "20")
            }))
    {
        return Err("本机热点记录格式异常".into());
    }
    let mut loaded = empty();
    loaded["lastSlot"] = slot.clone();
    for platform in PLATFORMS {
        let board = &saved["boards"][*platform];
        let rows = board["items"].as_array().ok_or("本机热点记录缺少榜单")?;
        let updated = &board["updatedAt"];
        if board.get("updatedAt").is_none()
            || !updated.is_null()
                && !updated
                    .as_str()
                    .is_some_and(|date| OffsetDateTime::parse(date, &Rfc3339).is_ok())
        {
            return Err("本机热点记录的更新时间无效".into());
        }
        loaded["boards"][*platform] = json!({"items":items(rows)?,"updatedAt":updated,
            "problem":label(&board["problem"],150)});
    }
    Ok(loaded)
}

fn label(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(max).collect())
}

fn metric(value: &Value) -> Option<Value> {
    value
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|_| value.clone())
}

fn safe_url(value: &Value) -> Option<String> {
    let url = Url::parse(value.as_str().filter(|url| url.len() <= 2000)?).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.to_string())
}

fn items(rows: &[Value]) -> Result<Vec<Value>, &'static str> {
    rows.iter()
        .take(100)
        .map(|row| {
            let title = label(
                row.get("title")
                    .filter(|value| !value.is_null())
                    .or_else(|| row.get("name"))
                    .unwrap_or(&Value::Null),
                300,
            )
            .ok_or("易撰返回的榜单条目不完整")?;
            let hot = metric(&row["hot"]).or_else(|| label(&row["hot"], 60).map(Value::from));
            let url = safe_url(
                row.get("url")
                    .filter(|value| !value.is_null())
                    .or_else(|| row.get("link"))
                    .unwrap_or(&Value::Null),
            );
            Ok(json!({"title":title,"rank":metric(&row["rank"]),"hot":hot,"url":url}))
        })
        .collect()
}

fn service_items(reply: &Value) -> Result<&[Value], &'static str> {
    let rows = reply["data"]["items"].as_array();
    match reply["status"].as_str() {
        Some("unsupported") => Err("易撰当前未开放所选平台的这项数据。"),
        Some("empty")
            if reply["data"].get("items").is_none() || rows.is_some_and(Vec::is_empty) =>
        {
            Ok(&[])
        }
        Some("ok" | "success") => rows.map(Vec::as_slice).ok_or(UNAVAILABLE),
        None if reply.get("status").is_none() => rows.map(Vec::as_slice).ok_or(UNAVAILABLE),
        _ => Err(UNAVAILABLE),
    }
}

pub(crate) fn view(root: &Path, refreshing: bool) -> Result<Value, Box<dyn Error>> {
    let cache = Cache::open(root)?;
    let raw = SNAPSHOT.read(&cache.dir)?;
    let current = decode(raw.as_deref())?;
    cache.check()?;
    Ok(json!({"boards":current["boards"],"refreshing":refreshing}))
}

pub(crate) fn refresh(
    root: &Path,
    mut call: impl FnMut(&str) -> Result<Value, String>,
    stopping: impl Fn() -> bool,
) -> Result<Value, Box<dyn Error>> {
    let cache = Cache::open(root)?;
    cache.check()?;
    SNAPSHOT.recover(&cache.dir)?;
    let raw = existing(&cache.dir, SNAPSHOT.file, SNAPSHOT.limit)?;
    let mut snapshot = decode(raw.as_deref())?;
    for platform in PLATFORMS {
        if stopping() {
            return Err("工作台正在关闭，本次热点记录未提交".into());
        }
        let result = call(platform)
            .and_then(|value| service_items(&value).and_then(items).map_err(str::to_owned));
        match result {
            Ok(rows) => {
                snapshot["boards"][*platform] = json!({"items":rows,"updatedAt":crate::workspace::projects::now()?,"problem":null})
            }
            Err(error) => {
                snapshot["boards"][*platform]["problem"] =
                    json!(error.chars().take(150).collect::<String>())
            }
        }
    }
    let bytes = serde_json::to_vec(&snapshot)?;
    if bytes.len() as u64 > SNAPSHOT.limit {
        return Err("本机热点记录超出可保存范围".into());
    }
    SNAPSHOT.save(&cache.dir, raw.as_deref(), &bytes, || {
        if stopping() {
            return Err("工作台正在关闭，本次热点记录未提交".into());
        }
        cache.check()
    })?;
    view(root, false)
}

pub(crate) fn comment_query(input: &Value) -> Result<Value, String> {
    if input.as_object().is_none_or(|object| {
        object
            .keys()
            .any(|key| !matches!(key.as_str(), "platform" | "input" | "cursor"))
    }) {
        return Err("评论查询参数无效".into());
    }
    let platform = input["platform"]
        .as_str()
        .filter(|platform| matches!(*platform, "douyin" | "xiaohongshu"))
        .ok_or("请选择抖音或小红书")?;
    let value = input["input"]
        .as_str()
        .filter(|value| value.len() <= 2000)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("请输入作品编号或完整链接")?;
    let xhs = platform == "xiaohongshu";
    let valid = |id: &str| {
        if xhs {
            id.len() == 24 && id.bytes().all(|c| c.is_ascii_hexdigit())
        } else {
            (10..=25).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_digit())
        }
    };
    let id = if valid(value) {
        value.to_ascii_lowercase()
    } else {
        let url = Url::parse(value).map_err(|_| "请输入作品编号或完整链接")?;
        let hosts: &[&str] = if xhs {
            &["www.xiaohongshu.com", "xiaohongshu.com"]
        } else {
            &[
                "www.douyin.com",
                "douyin.com",
                "www.iesdouyin.com",
                "iesdouyin.com",
            ]
        };
        if url.scheme() != "https"
            || url.port_or_known_default() != Some(443)
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.host_str().is_some_and(|host| hosts.contains(&host))
        {
            return Err("请输入所选平台的官方作品链接".into());
        }
        let path = url.path().strip_suffix('/').unwrap_or(url.path());
        let found = if xhs {
            path.strip_prefix("/explore/")
                .or_else(|| path.strip_prefix("/discovery/item/"))
        } else {
            let path = path.strip_prefix("/share").unwrap_or(path);
            path.strip_prefix("/video/")
                .or_else(|| path.strip_prefix("/note/"))
                .or_else(|| path.strip_prefix("/slides/"))
        };
        found
            .filter(|id| valid(id))
            .ok_or("作品链接没有可核对的编号")?
            .to_ascii_lowercase()
    };
    let mut query = json!({"mode":"comments","platform":platform,"workId":id,"count":20});
    if let Some(cursor) = input.get("cursor") {
        if cursor_token(cursor).is_none() {
            return Err("评论分页编号无效".into());
        }
        query["cursor"] = cursor.clone();
    }
    Ok(query)
}

fn cursor_token(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 1000)
        .map(str::to_owned)
        .or_else(|| {
            value
                .as_u64()
                .filter(|number| *number <= 9_007_199_254_740_991)
                .map(|number| number.to_string())
        })
}

pub(crate) fn comment_page(reply: &Value, previous: &Value) -> Result<Value, String> {
    let rows = service_items(reply)?
        .iter()
        .take(50)
        .map(|row| {
            let text = label(&row["text"], 4000).ok_or("易撰返回的评论条目不完整")?;
            let author = row["user"]
                .get("nickname")
                .or_else(|| row["user"].get("name"))
                .unwrap_or(&row["user"]);
            Ok::<_, &str>(
                json!({"text":text,"author":label(author,100).unwrap_or_default(),
            "likeCount":metric(&row["likeCount"]),"replyCount":metric(&row["replyCount"])}),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let data = &reply["data"];
    let cursor = &data["cursor"];
    let has_more = data["hasMore"] == true;
    let next = (has_more
        && cursor_token(cursor).is_some_and(|next| Some(next) != cursor_token(previous)))
    .then_some(cursor);
    Ok(json!({"items":rows,"nextCursor":next,"continuationUnknown":has_more && next.is_none()}))
}

#[cfg(test)]
#[test]
fn research_topics_preserves_legacy_boards_when_a_platform_fails() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let mut old = empty();
    old["lastSlot"] = json!("2026-11-09T20");
    old["boards"]["douyin"] = json!({"items":[{"title":"旧热点","rank":1,"hot":"30 万","url":null}],
        "updatedAt":"2026-11-09T12:00:00Z","problem":null});
    std::fs::write(root.join(SNAPSHOT.file), old.to_string()).unwrap();
    let output = refresh(&root, |platform| match platform {
        "douyin" => Err("接口不可用".into()),
        "xiaohongshu" => Ok(json!({"status":"ok","data":{"items":[{"name":"新热点","hot":200,"link":"javascript:alert(1)"}]}})),
        _ => Ok(json!({"status":"empty"})),
    }, || false).unwrap();
    assert_eq!(output["boards"]["douyin"]["items"][0]["title"], "旧热点");
    assert_eq!(
        output["boards"]["douyin"]["updatedAt"],
        "2026-11-09T12:00:00Z"
    );
    assert_eq!(output["boards"]["douyin"]["problem"], "接口不可用");
    assert_eq!(
        output["boards"]["xiaohongshu"]["items"][0]["title"],
        "新热点"
    );
    assert!(output["boards"]["xiaohongshu"]["items"][0]["url"].is_null());
    let saved: Value =
        serde_json::from_slice(&std::fs::read(root.join(SNAPSHOT.file)).unwrap()).unwrap();
    assert_eq!(saved["lastSlot"], "2026-11-09T20");
    let query = comment_query(&json!({"platform":"xiaohongshu","input":
        "https://www.xiaohongshu.com/explore/0123456789ABCDEF01234567","cursor":0}))
    .unwrap();
    assert_eq!(query["workId"], "0123456789abcdef01234567");
    let results = comment_page(
        &json!({"status":"ok","data":{"hasMore":true,"cursor":"0",
         "items":[{"text":"评论","user":{"nickname":"作者"}}]}}),
        &query["cursor"],
    )
    .unwrap();
    assert_eq!(results["items"][0]["author"], "作者");
    assert_eq!(results["continuationUnknown"], true);
}
