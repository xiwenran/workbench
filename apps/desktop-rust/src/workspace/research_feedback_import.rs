use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tauri::Url;
use time::{macros::format_description, OffsetDateTime, UtcOffset};

const METRICS: &[&str] = &[
    "views",
    "impressions",
    "likes",
    "comments",
    "shares",
    "saves",
    "followersGained",
    "profileClicks",
    "linkClicks",
    "avgWatchSeconds",
];
const ALIASES: &[(&str, &[&str])] = &[
    (
        "postId",
        &[
            "作品编号",
            "笔记ID",
            "笔记id",
            "作品ID",
            "postId",
            "post_id",
            "Post id",
            "Tweet id",
            "id",
            "contentData.id",
        ],
    ),
    (
        "title",
        &[
            "标题",
            "title",
            "Post text",
            "Tweet text",
            "text",
            "contentData.title",
        ],
    ),
    (
        "url",
        &[
            "作品链接",
            "笔记链接",
            "链接",
            "url",
            "Permalink",
            "Tweet permalink",
            "contentData.pageUrl",
        ],
    ),
    ("publishedAt", &["发布时间", "published_at"]),
    (
        "views",
        &[
            "阅读量",
            "播放量",
            "views",
            "contentData.read",
            "contentData.play",
        ],
    ),
    ("impressions", &["曝光量", "Impressions", "impressions"]),
    (
        "likes",
        &["点赞", "点赞量", "Likes", "likes", "contentData.great"],
    ),
    (
        "comments",
        &[
            "评论",
            "评论量",
            "Replies",
            "comments",
            "contentData.comment",
        ],
    ),
    ("shares", &["分享", "分享量", "shares", "contentData.share"]),
    (
        "saves",
        &[
            "收藏",
            "收藏量",
            "Bookmarks",
            "saves",
            "contentData.collect",
        ],
    ),
    ("followersGained", &["涨粉", "followers_gained"]),
    ("profileClicks", &["主页点击", "profile_clicks"]),
    ("linkClicks", &["链接点击", "link_clicks"]),
    ("avgWatchSeconds", &["平均观看秒数", "avg_watch_seconds"]),
];
const MAX_NUMBER: f64 = 9_007_199_254_740_991.0;

pub(super) fn bounded<'a>(value: &'a Value, label: &str, max: usize) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|value| {
            !value.trim().is_empty()
                && value.encode_utf16().count() <= max
                && !value.chars().any(
                    |c| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}'),
                )
        })
        .map(str::trim)
        .ok_or_else(|| format!("{label}无效"))
}

pub(super) fn time(value: &str, label: &str) -> Result<String, String> {
    use time::format_description::well_known::Rfc3339;
    let parsed = OffsetDateTime::parse(value.trim(), &Rfc3339)
        .map_err(|_| format!("{label}需要带时区的有效时间"))?;
    parsed
        .to_offset(UtcOffset::UTC)
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .map_err(|_| format!("{label}无效"))
}

fn finish_field(row: &mut Vec<String>, field: &mut Vec<u8>) -> Result<(), String> {
    let value = String::from_utf8(std::mem::take(field)).map_err(|_| "CSV 含无效字符")?;
    if row.len() >= 100 || value.encode_utf16().count() > 20_000 {
        return Err("CSV 列数或单个单元格超出限制".into());
    }
    row.push(value);
    Ok(())
}

fn csv(text: &str) -> Result<Vec<Vec<String>>, String> {
    let mut rows = Vec::new();
    let (mut row, mut field) = (Vec::new(), Vec::new());
    let (mut quoted, mut closed) = (false, false);
    let mut bytes = text.bytes().peekable();
    while let Some(byte) = bytes.next() {
        if quoted {
            if byte == b'"' && bytes.peek() == Some(&b'"') {
                bytes.next();
                field.push(b'"');
            } else if byte == b'"' {
                quoted = false;
                closed = true;
            } else {
                field.push(byte);
            }
        } else if matches!(byte, b',' | b'\n' | b'\r') {
            finish_field(&mut row, &mut field)?;
            closed = false;
            if byte != b',' {
                if row.iter().any(|value| !value.trim().is_empty()) {
                    rows.push(std::mem::take(&mut row));
                } else {
                    row.clear();
                }
                if byte == b'\r' && bytes.peek() == Some(&b'\n') {
                    bytes.next();
                }
            }
        } else if byte == b'"' && field.is_empty() && !closed {
            quoted = true;
        } else if byte == b'"' || closed {
            return Err("CSV 引号格式无效".into());
        } else {
            field.push(byte);
        }
        if rows.len() > 1001 || field.len() > 60_000 {
            return Err("CSV 超过单次导入限制".into());
        }
    }
    if quoted {
        return Err("CSV 引号未闭合".into());
    }
    finish_field(&mut row, &mut field)?;
    if row.iter().any(|value| !value.trim().is_empty()) {
        rows.push(row);
    }
    Ok(rows)
}

struct Table {
    columns: Vec<String>,
    rows: Vec<Map<String, Value>>,
}

fn table(input: &Value) -> Result<Table, String> {
    let text = input["text"]
        .as_str()
        .filter(|text| text.len() <= 2_000_000)
        .ok_or("请选择不超过 2 MB 的数据文件")?
        .trim_start_matches('\u{feff}');
    let (columns, rows) = match input["format"].as_str() {
        Some("csv") => {
            let mut rows = csv(text)?.into_iter();
            let columns: Vec<_> = rows
                .next()
                .ok_or("CSV 缺少表头")?
                .into_iter()
                .map(|value| value.trim().to_owned())
                .collect();
            if columns
                .iter()
                .any(|name| name.is_empty() || name.encode_utf16().count() > 120)
                || columns.iter().collect::<HashSet<_>>().len() != columns.len()
            {
                return Err("CSV 表头为空或重复".into());
            }
            let input = rows
                .enumerate()
                .map(|(index, row)| {
                    if row.len() != columns.len() {
                        return Err(format!("第 {} 行与表头列数不一致", index + 2));
                    }
                    Ok(columns
                        .iter()
                        .cloned()
                        .zip(row.into_iter().map(Value::from))
                        .collect())
                })
                .collect::<Result<Vec<_>, String>>()?;
            (columns, input)
        }
        Some("json") => {
            let rows: Vec<Map<String, Value>> =
                serde_json::from_str(text).map_err(|_| "JSON 需要是作品对象数组")?;
            let mut seen = HashSet::new();
            let columns = rows
                .iter()
                .flat_map(|row| row.keys())
                .filter(|name| seen.insert((*name).clone()))
                .cloned()
                .collect();
            (columns, rows)
        }
        _ => return Err("请选择 CSV 或 JSON 格式".into()),
    };
    if rows.is_empty() || rows.len() > 1000 || columns.len() > 100 {
        return Err("每次导入需要 1 至 1000 篇作品，最多 100 列".into());
    }
    Ok(Table { columns, rows })
}

pub(crate) fn inspect(input: &Value) -> Result<Value, String> {
    inspect_with_samples(input, 0)
}

pub(crate) fn inspect_with_samples(input: &Value, limit: usize) -> Result<Value, String> {
    let table = table(input)?;
    let suggestions: Map<String, Value> = ALIASES
        .iter()
        .filter_map(|(key, names)| {
            let mut matches = table
                .columns
                .iter()
                .filter(|name| names.contains(&name.as_str()));
            let name = matches.next()?;
            matches
                .next()
                .is_none()
                .then(|| ((*key).to_owned(), Value::from(name.clone())))
        })
        .collect();
    let row_count = table.rows.len();
    let mut result =
        json!({"columns":table.columns,"suggestedMapping":suggestions,"rowCount":row_count});
    if limit > 0 {
        result["sampleRows"] = json!(table.rows.into_iter().take(limit).collect::<Vec<_>>());
    }
    Ok(result)
}

fn cell(value: Option<&Value>) -> Result<String, String> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => Ok(text.trim().to_owned()),
        Some(Value::Number(number)) => {
            let value = number
                .as_f64()
                .ok_or("数字精度无效，作品编号请保存为文本")?;
            if value.fract() == 0.0 && value.abs() > MAX_NUMBER {
                return Err("数字精度无效，作品编号请保存为文本".into());
            }
            Ok(value.to_string())
        }
        _ => Err("映射列需要是文字或数字".into()),
    }
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 {
        json!(value as u64)
    } else {
        json!(value)
    }
}

fn metric(raw: String) -> Result<Value, String> {
    if raw.is_empty() || ["--", "-", "N/A", "null", "未取得", "暂无"].contains(&raw.as_str()) {
        return Ok(
            json!({"value":null,"raw":(!raw.is_empty()).then_some(raw),"exact":true,"status":"not_provided"}),
        );
    }
    let clean = raw.replace(',', "");
    let (suffix, multiplier) = match clean.chars().next_back() {
        Some('万') => ('万', 10_000.0),
        Some('亿') => ('亿', 100_000_000.0),
        Some(c @ ('k' | 'K')) => (c, 1000.0),
        Some(c @ ('m' | 'M')) => (c, 1_000_000.0),
        _ => ('\0', 1.0),
    };
    let text = clean.strip_suffix(suffix).unwrap_or(&clean);
    let digits = |value: &str| !value.is_empty() && value.bytes().all(|c| c.is_ascii_digit());
    if !text
        .split_once('.')
        .map_or_else(|| digits(text), |(a, b)| digits(a) && digits(b))
    {
        return Err(format!(
            "指标需要非负数字或空值：{}",
            raw.chars().take(30).collect::<String>()
        ));
    }
    let value = text.parse::<f64>().map_err(|_| "指标数值无法读取")? * multiplier;
    if !value.is_finite() || value > MAX_NUMBER {
        return Err("指标数值超过精确范围".into());
    }
    Ok(json!({"value":number(value),"raw":raw,"exact":suffix == '\0',"status":"available"}))
}

fn canonical_url(platform: &str, url: &Url, id: &str) -> Result<String, String> {
    let hosts: &[&str] = match platform {
        "xhs" => &["www.xiaohongshu.com", "xiaohongshu.com"],
        "douyin" => &["www.douyin.com", "douyin.com"],
        "x" => &["x.com", "www.x.com", "twitter.com", "www.twitter.com"],
        _ => return Err("运营反馈账号平台无效".into()),
    };
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.host_str().is_some_and(|host| hosts.contains(&host))
    {
        return Err("作品链接不属于该平台".into());
    }
    let segments: Vec<_> = url.path().split('/').collect();
    let matched = segments.windows(2).any(|pair| {
        pair[1] == id
            && match platform {
                "xhs" => pair[0] == "explore",
                "douyin" => {
                    matches!(pair[0], "video" | "note") && id.bytes().all(|c| c.is_ascii_digit())
                }
                _ => pair[0] == "status" && id.bytes().all(|c| c.is_ascii_digit()),
            }
    }) || platform == "xhs"
        && segments
            .windows(3)
            .any(|pair| pair == ["discovery", "item", id]);
    if !matched {
        return Err("作品编号与平台链接不一致".into());
    }
    Ok(format!(
        "https://{}{}",
        hosts[0],
        url.path().trim_end_matches('/')
    ))
}

pub(crate) fn parse(input: &Value, platform: &str) -> Result<Value, String> {
    let file = bounded(&input["fileName"], "文件名", 150)?;
    if file.contains(['/', '\\', ':']) {
        return Err("文件名不能包含路径".into());
    }
    let table = table(input)?;
    let mapping = input["mapping"].as_object().ok_or("请确认字段对应关系")?;
    let mut used = HashSet::new();
    for (field, column) in mapping {
        let column = column
            .as_str()
            .filter(|column| {
                table.columns.iter().any(|name| name == column)
                    && ALIASES.iter().any(|(name, _)| name == field)
            })
            .ok_or("映射列不存在")?;
        if !used.insert(column) {
            return Err("同一列不能映射到多个字段".into());
        }
    }
    if !mapping.contains_key("postId") && !mapping.contains_key("url") {
        return Err("至少选择作品编号或作品链接列".into());
    }
    if !METRICS.iter().any(|key| mapping.contains_key(*key)) {
        return Err("至少选择一项指标列".into());
    }
    let observed = time(bounded(&input["observedAt"], "采集时间", 80)?, "采集时间")?;
    let basis = input["basis"]
        .as_str()
        .filter(|value| matches!(*value, "lifetime" | "period"))
        .ok_or("请选择累计或区间口径")?;
    let (period_start, period_end) = if basis == "period" {
        let from = time(bounded(&input["periodStart"], "开始时间", 80)?, "开始时间")?;
        let to = time(bounded(&input["periodEnd"], "结束时间", 80)?, "结束时间")?;
        if from >= to || to > observed {
            return Err("统计区间的起止时间无效".into());
        }
        (Some(from), Some(to))
    } else {
        (None, None)
    };
    let mut ids = HashSet::new();
    let mut rows = Vec::new();
    for (index, row) in table.rows.iter().enumerate() {
        let get = |name: &str| {
            cell(
                mapping
                    .get(name)
                    .and_then(Value::as_str)
                    .and_then(|column| row.get(column)),
            )
        };
        let raw_url = get("url")?;
        let url = if raw_url.is_empty() {
            None
        } else {
            Some(Url::parse(&raw_url).map_err(|_| "作品链接格式无效")?)
        };
        let mut id = get("postId")?;
        if id.is_empty() {
            id = url
                .as_ref()
                .and_then(|url| url.path().trim_end_matches('/').rsplit('/').next())
                .unwrap_or("")
                .to_owned();
        }
        if id.is_empty()
            || id.len() > 200
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err(format!("第 {} 篇作品编号无效", index + 1));
        }
        if !ids.insert(id.clone()) {
            return Err(format!("同一份文件中作品编号重复：{id}"));
        }
        let url = url
            .as_ref()
            .map(|url| canonical_url(platform, url, &id))
            .transpose()?;
        let title: String = get("title")?.chars().take(500).collect();
        let published = get("publishedAt")?;
        let published = (!published.is_empty())
            .then(|| time(&published, "发布时间"))
            .transpose()?;
        let metrics: Map<String, Value> = METRICS
            .iter()
            .map(|key| {
                get(key)
                    .and_then(metric)
                    .map(|value| ((*key).to_owned(), value))
            })
            .collect::<Result<_, _>>()?;
        rows.push(
            json!({"platformPostId":id,"title":if title.is_empty(){format!("作品 {id}")}else{title},
            "url":url,"publishedAt":published,"metrics":metrics}),
        );
    }
    let mut result = json!({"fileName":file,"observedAt":observed,"basis":basis,"periodStart":period_start,"periodEnd":period_end,
        "rows":rows,"columns":table.columns,"mapping":mapping});
    result["digest"] = Value::from(digest(&result));
    Ok(result)
}

fn ordered(value: &Value, keys: &[&str]) -> String {
    keys.iter()
        .map(|key| format!("\"{key}\":{}", value[*key]))
        .collect::<Vec<_>>()
        .join(",")
}

fn digest(value: &Value) -> String {
    let mut rows: Vec<_> = value["rows"].as_array().into_iter().flatten().collect();
    rows.sort_by(|a, b| {
        let a = a["platformPostId"].as_str().unwrap_or_default();
        let b = b["platformPostId"].as_str().unwrap_or_default();
        let rank = |key: &str| {
            key.bytes()
                .map(|byte| match byte {
                    b'_' => 0,
                    b'-' => 1,
                    _ => byte.to_ascii_lowercase().saturating_add(2),
                })
                .collect::<Vec<_>>()
        };
        rank(a).cmp(&rank(b)).then_with(|| b.cmp(a))
    });
    let rows = rows
        .into_iter()
        .map(|row| {
            let metrics = METRICS
                .iter()
                .map(|key| {
                    format!(
                        "\"{key}\":{{{}}}",
                        ordered(&row["metrics"][*key], &["value", "raw", "exact", "status"])
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            format!(
                "{{{},\"metrics\":{{{metrics}}}}}",
                ordered(row, &["platformPostId", "title", "url", "publishedAt"])
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let canonical = format!(
        "{{\"rows\":[{rows}],\"mapping\":{},{}}}",
        value["mapping"],
        ordered(value, &["observedAt", "basis", "periodStart", "periodEnd"])
    );
    format!("{:x}", Sha256::digest(canonical.as_bytes()))
}
