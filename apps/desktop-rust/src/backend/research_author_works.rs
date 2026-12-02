use super::{research_topics::InstalledCli, Backend};
use crate::workspace::research::{read_active, Read};
use tauri::Url;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const DAY_MS: i64 = 86_400_000;
const CHINA_OFFSET_MS: i64 = 8 * 3_600_000;
const PAGE_SIZE: usize = 20;
const MAX_PAGES: usize = 4;

fn cache_file(app_data: &Path, account_id: &str) -> PathBuf {
    app_data
        .join("research")
        .join("author-works")
        .join(format!("{account_id}.json"))
}

fn find_account(backend: &Backend, project_id: &str, account_id: &str) -> Result<Value, String> {
    let list = read_active(&backend.workspace, project_id, Read::Accounts, None)
        .map_err(|error| error.to_string())?;
    list.as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"].as_str() == Some(account_id)))
        .cloned()
        .ok_or_else(|| "找不到该关注账号。".into())
}

pub(super) fn read_cached(
    backend: &Backend,
    project_id: &str,
    account_id: &str,
) -> Result<Value, String> {
    let _ = find_account(backend, project_id, account_id)?;
    let path = cache_file(&backend.engine.app_data, account_id);
    if !path.is_file() {
        return Ok(Value::Null);
    }
    let raw = fs::read_to_string(&path).map_err(|_| "无法读取本地作品缓存")?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| "本地作品缓存格式无效")?;
    if parsed["accountId"].as_str() != Some(account_id) {
        return Ok(Value::Null);
    }
    Ok(parsed)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ymd_from_china_ms(ms: i64) -> String {
    let days_since_epoch = ms.div_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days_since_epoch);
    format!("{year:04}-{month:02}-{day:02}")
}

fn iso_utc_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn extract_author_id(url: &str, platform: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?;
    let path = parsed.path().trim_end_matches('/');
    if platform == "xiaohongshu" {
        if !matches!(host, "www.xiaohongshu.com" | "xiaohongshu.com") {
            return None;
        }
        let rest = path.strip_prefix("/user/profile/")?;
        let id = rest.split('/').next()?;
        if id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(id.to_ascii_lowercase());
        }
        None
    } else {
        if !matches!(host, "www.douyin.com" | "douyin.com" | "www.iesdouyin.com" | "iesdouyin.com") {
            return None;
        }
        let rest = path
            .strip_prefix("/share/user/")
            .or_else(|| path.strip_prefix("/user/"))?;
        let id = rest.split('/').next()?;
        if (6..=150).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Some(id.to_owned());
        }
        None
    }
}

fn parse_published_on(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.len() >= 10
        && s.as_bytes().get(4) == Some(&b'-')
        && s.as_bytes().get(7) == Some(&b'-')
        && s[..4].bytes().all(|b| b.is_ascii_digit())
        && s[5..7].bytes().all(|b| b.is_ascii_digit())
        && s[8..10].bytes().all(|b| b.is_ascii_digit())
    {
        return Some(s[..10].to_owned());
    }
    None
}

fn opt_u64(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_i64().filter(|&n| n >= 0).map(|n| n as u64))
}

fn parse_work(raw: &Value, platform: &str, author_id: &str) -> Option<Value> {
    let url_str = raw["url"].as_str()?;
    let parsed = Url::parse(url_str).ok()?;
    let host = parsed.host_str()?;
    let path = parsed.path().trim_end_matches('/');

    if platform == "xiaohongshu" {
        if !matches!(host, "www.xiaohongshu.com" | "xiaohongshu.com") {
            return None;
        }
    } else if !matches!(host, "www.douyin.com" | "douyin.com" | "www.iesdouyin.com" | "iesdouyin.com") {
        return None;
    }

    let returned_id = raw["extAuthorId"]
        .as_str()
        .or_else(|| raw["author"]["extAuthorId"].as_str());
    let path_owner = path
        .strip_prefix("/user/profile/")
        .and_then(|rest| rest.split('/').next());
    let owner = path_owner.or(returned_id)?;
    let matches_owner = if platform == "xiaohongshu" {
        owner.eq_ignore_ascii_case(author_id)
    } else {
        owner == author_id
    };
    if !matches_owner {
        return None;
    }

    let work_id = if platform == "xiaohongshu" {
        path.strip_prefix("/user/profile/")
            .and_then(|rest| rest.split('/').nth(1))
            .or_else(|| path.strip_prefix("/explore/"))
            .or_else(|| path.strip_prefix("/discovery/item/"))
            .or_else(|| raw["id"].as_str())?
            .to_ascii_lowercase()
    } else {
        path.rsplit('/').next().or_else(|| raw["id"].as_str())?.to_owned()
    };

    let title = raw["title"].as_str()?.trim();
    if title.is_empty() {
        return None;
    }
    let published_on = parse_published_on(raw["publishedAt"].as_str()?)?;
    let metrics = &raw["metrics"];
    Some(json!({
        "id": work_id,
        "title": title.chars().take(300).collect::<String>(),
        "url": parsed.as_str(),
        "publishedOn": published_on,
        "views": opt_u64(&metrics["view"]),
        "likes": opt_u64(&metrics["like"]),
        "saves": opt_u64(&metrics["favorite"]),
        "comments": opt_u64(&metrics["comment"]),
    }))
}

pub(super) fn refresh(
    backend: &Backend,
    project_id: &str,
    account_id: &str,
) -> Result<Value, String> {
    let account = find_account(backend, project_id, account_id)?;
    let platform = match account["platform"].as_str() {
        Some("xhs") => "xiaohongshu",
        Some("douyin") => "douyin",
        _ => return Err("暂不支持该账号平台的作品刷新。".into()),
    };
    let name = account["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("账号名称无效")?;
    let url = account["url"].as_str().ok_or("账号主页链接无效")?;
    let author_id = extract_author_id(url, platform)
        .ok_or("此账号缺少可核对的公开主页编号。请使用完整主页链接。")?;

    let cli = InstalledCli::open(&backend.engine.home)?;
    let now = now_ms();
    let today_cn = ((now + CHINA_OFFSET_MS).div_euclid(DAY_MS)) * DAY_MS;
    let days: Vec<String> = (0..14)
        .map(|i| ymd_from_china_ms(today_cn - (13 - i) * DAY_MS))
        .collect();
    let day_set: HashSet<&str> = days.iter().map(String::as_str).collect();

    let mut accepted: HashMap<String, Value> = HashMap::new();
    let mut partial = false;
    let mut fetched_at = iso_utc_from_ms(now);

    for page in 1..=MAX_PAGES {
        let query = json!({
            "intent": "works_search",
            "scope": "public",
            "platform": platform,
            "authorName": name,
            "timeRange": "14d",
            "page": page,
            "pageSize": PAGE_SIZE,
            "sort_by": "published_at",
            "order": "desc"
        });
        let reply = cli.call(&["query", "--json", &query.to_string()], &backend.closing)?;
        if page == 1 {
            if let Some(ts) = reply["fetchedAt"].as_str().filter(|s| !s.is_empty()) {
                fetched_at = ts.to_owned();
            }
        }
        let items = reply["items"]
            .as_array()
            .or_else(|| reply["data"]["items"].as_array())
            .cloned()
            .unwrap_or_default();
        for row in items.iter().take(PAGE_SIZE) {
            if let Some(work) = parse_work(row, platform, &author_id) {
                let id = work["id"].as_str().unwrap_or_default().to_owned();
                let date = work["publishedOn"].as_str().unwrap_or_default();
                if day_set.contains(date) && !accepted.contains_key(&id) {
                    accepted.insert(id, work);
                }
            }
        }
        let has_more = reply["data"]["hasMore"].as_bool() == Some(true)
            || reply["hasMore"].as_bool() == Some(true);
        if !has_more || items.is_empty() {
            break;
        }
        if page == MAX_PAGES {
            partial = true;
        }
    }

    let mut works: Vec<Value> = accepted.into_values().collect();
    works.sort_by(|a, b| {
        b["publishedOn"]
            .as_str()
            .cmp(&a["publishedOn"].as_str())
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });

    let mut payload = json!({
        "accountId": account_id,
        "fetchedAt": fetched_at,
        "days": days,
        "partial": partial,
        "source": "library",
        "items": works,
    });
    let digest = Sha256::digest(payload.to_string().as_bytes());
    let sample_id: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    payload["sampleId"] = json!(sample_id);

    let path = cache_file(&backend.engine.app_data, account_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建作品缓存目录")?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&payload).map_err(|_| "序列化作品缓存失败")?)
        .map_err(|_| "写入作品缓存失败")?;
    fs::rename(&tmp, &path).map_err(|_| "保存作品缓存失败")?;
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_xhs_and_douyin_author_ids() {
        assert_eq!(
            extract_author_id("https://www.xiaohongshu.com/user/profile/5f1a2b3c4d5e6f708192a3b4", "xiaohongshu").as_deref(),
            Some("5f1a2b3c4d5e6f708192a3b4")
        );
        assert_eq!(
            extract_author_id("https://www.douyin.com/user/MS4wLjABAAAA_test-123", "douyin").as_deref(),
            Some("MS4wLjABAAAA_test-123")
        );
        assert!(extract_author_id("https://example.com/user/123", "xiaohongshu").is_none());
    }
}
