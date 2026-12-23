use super::{numeric_id, safe_label, validate_arguments, ACCOUNT, FAILURE, FILES};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::collections::HashSet;

const QUOTA: &str = "get_quota";
const META: &str = "file_meta";
const SEARCH: &str = "file_keyword_search";

#[allow(dead_code)]
pub(in crate::backend::products) const TOOLS: &[&str] = &[ACCOUNT, QUOTA, FILES, META, SEARCH];

pub(super) struct Query {
    kind: Kind,
    expected_account: Option<String>,
}

enum Kind {
    Account,
    Quota,
    Directory {
        path: String,
        page: u64,
    },
    Search {
        path: String,
        keyword: String,
        page: u64,
        count: u64,
    },
    Metadata {
        ids: Vec<u64>,
    },
}

impl Query {
    pub(super) fn parse(tool: &str, args: &Value) -> Result<Self, String> {
        let fields = args.as_object().ok_or("网盘查询参数无效")?;
        let allowed: &[&str] = match tool {
            ACCOUNT => &[],
            QUOTA => &["expectedAccountId"],
            FILES => &["dir", "page", "expectedAccountId"],
            SEARCH => &["dir", "key", "page", "num", "expectedAccountId"],
            META => &["fsids", "expectedAccountId"],
            _ => return Err("此会话仅提供已登记的网盘只读查询".into()),
        };
        if fields.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err("网盘查询包含未支持的参数".into());
        }
        let expected_account = fields
            .get("expectedAccountId")
            .map(|id| numeric_id(id).ok_or("网盘原账号编号无效"))
            .transpose()?;
        let kind = match tool {
            ACCOUNT => Kind::Account,
            QUOTA => Kind::Quota,
            FILES | SEARCH => {
                let path = directory_argument(fields.get("dir"))?;
                let page = optional_number(fields.get("page"), 1, 10000)?;
                if page > 1 && expected_account.is_none() {
                    return Err("读取下一页须提供第一页返回的原网盘账号编号".into());
                }
                if tool == FILES {
                    Kind::Directory { path, page }
                } else {
                    let keyword = args["key"]
                        .as_str()
                        .map(str::trim)
                        .filter(|key| safe_label(key, 8192))
                        .ok_or("网盘搜索关键词无效")?;
                    let count = optional_number(fields.get("num"), 50, 1000)?;
                    Kind::Search {
                        path,
                        keyword: keyword.into(),
                        page,
                        count,
                    }
                }
            }
            META => {
                if expected_account.is_none() {
                    return Err("读取对象详情前须先核对网盘账号编号".into());
                }
                let values = args["fsids"]
                    .as_array()
                    .filter(|items| (1..=10).contains(&items.len()))
                    .ok_or("网盘详情一次可核对 1 至 10 个对象编号")?;
                let mut seen = HashSet::new();
                let mut ids = Vec::with_capacity(values.len());
                for value in values {
                    let id = number(value)
                        .filter(|id| *id != 0 && seen.insert(*id))
                        .ok_or("网盘对象编号无效或重复")?;
                    ids.push(id);
                }
                Kind::Metadata { ids }
            }
            _ => unreachable!(),
        };
        Ok(Self {
            kind,
            expected_account,
        })
    }

    pub(super) fn tool(&self) -> &'static str {
        match self.kind {
            Kind::Account => ACCOUNT,
            Kind::Quota => QUOTA,
            Kind::Directory { .. } => FILES,
            Kind::Search { .. } => SEARCH,
            Kind::Metadata { .. } => META,
        }
    }

    pub(super) fn verify_account(&self, actual: &str) -> Result<(), String> {
        if self
            .expected_account
            .as_deref()
            .is_some_and(|expected| expected != actual)
        {
            return Err("当前网盘账号与原查询不一致".into());
        }
        Ok(())
    }

    pub(super) fn arguments(&self, schema: &Value) -> Result<Value, String> {
        let variants = match &self.kind {
            Kind::Account | Kind::Quota => vec![json!({})],
            Kind::Directory { path, page } => vec![
                json!({"dir":utf8_percent_encode(path,NON_ALPHANUMERIC).to_string(),"page":page}),
            ],
            Kind::Search {
                path,
                keyword,
                page,
                count,
            } => {
                let pages = [json!(page.to_string()), json!(page)];
                let sizes = [json!(count.to_string()), json!(count)];
                pages
                    .iter()
                    .flat_map(|page| {
                        sizes.iter().map(
                            move |size| json!({"dir":path,"key":keyword,"page":page,"num":size}),
                        )
                    })
                    .collect()
            }
            Kind::Metadata { ids } => vec![
                json!({"fsids":ids}),
                json!({"fsids":json!(ids).to_string()}),
                json!({"fsids":ids.iter().map(u64::to_string).collect::<Vec<_>>()}),
            ],
        };
        variants
            .into_iter()
            .find(|args| validate_arguments(schema, args, 0).is_ok())
            .ok_or_else(|| "百度网盘当前工具未接受这组查询参数".into())
    }

    pub(super) fn response(&self, raw: &Value, account: &str) -> Result<Value, String> {
        match &self.kind {
            Kind::Quota => quota(raw, account),
            Kind::Directory { path, page } => file_page(raw, path, *page, None, account),
            Kind::Search {
                path,
                keyword,
                page,
                ..
            } => file_page(raw, path, *page, Some(keyword), account),
            Kind::Metadata { ids } => metadata(raw, ids, account),
            Kind::Account => Err(FAILURE.into()),
        }
    }
}

fn optional_number(value: Option<&Value>, default: u64, max: u64) -> Result<u64, String> {
    match value {
        None => Ok(default),
        Some(value) => number(value)
            .filter(|number| (1..=max).contains(number))
            .ok_or_else(|| "网盘查询页码或每页数量无效".into()),
    }
}

fn number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_str()
            .filter(|value| !value.is_empty() && value.bytes().all(|ch| ch.is_ascii_digit()))
            .and_then(|value| value.parse().ok())
    })
}

fn directory_argument(value: Option<&Value>) -> Result<String, String> {
    let Some(value) = value else {
        return Ok("/".into());
    };
    let raw = value
        .as_str()
        .filter(|text| text.len() <= 8192)
        .ok_or("网盘目录无效")?;
    let path = if raw.starts_with('/') {
        raw.to_owned()
    } else {
        percent_decode_str(raw)
            .decode_utf8()
            .map_err(|_| "网盘目录编码无效")?
            .into_owned()
    };
    if !valid_path(&path) {
        return Err("网盘目录须为完整路径".into());
    }
    Ok(path)
}

fn valid_path(path: &str) -> bool {
    path == "/"
        || (safe_label(path, 4096)
            && path.strip_prefix('/').is_some_and(|rest| {
                rest.split('/').all(|part| {
                    !part.is_empty() && part != "." && part != ".." && !part.contains('\\')
                })
            }))
}

fn quota(result: &Value, account: &str) -> Result<Value, String> {
    let total = number(&result["total"]).ok_or("网盘没有返回总容量")?;
    let used = number(&result["used"]).ok_or("网盘没有返回已用容量")?;
    let free = number(&result["free"]);
    let expire = result["expire"]
        .as_bool()
        .or_else(|| match number(&result["expire"]) {
            Some(0) => Some(false),
            Some(1) => Some(true),
            _ => None,
        });
    Ok(
        json!({"accountId":account,"total":total,"used":used,"remaining":total.saturating_sub(used),"free":free,"expire":expire}),
    )
}

fn child_of(path: &str, parent: &str, recursive: bool) -> bool {
    let tail = if parent == "/" {
        path.strip_prefix('/')
    } else {
        path.strip_prefix(parent)
            .and_then(|tail| tail.strip_prefix('/'))
    };
    tail.is_some_and(|tail| !tail.is_empty() && (recursive || !tail.contains('/')))
}

fn file_page(
    result: &Value,
    parent: &str,
    page: u64,
    keyword: Option<&str>,
    account: &str,
) -> Result<Value, String> {
    let in_scope = |path: &str| child_of(path, parent, keyword.is_some());
    let list = rows(result, 1000, |row, id| {
        let raw = row["path"].as_str().ok_or("网盘对象路径缺失")?;
        let path = if valid_path(raw) && in_scope(raw) {
            raw.to_owned()
        } else {
            percent_decode_str(raw)
                .decode_utf8()
                .ok()
                .filter(|path| valid_path(path) && in_scope(path))
                .ok_or("网盘返回了其他目录的对象")?
                .into_owned()
        };
        Ok(file(row, id, &path))
    })?;
    let has_more = match result.get("has_more") {
        Some(value) => value.as_bool().or_else(|| {
            number(value)
                .filter(|flag| *flag <= 1)
                .map(|flag| flag == 1)
        }),
        None => list.is_empty().then_some(false),
    };
    let mut page =
        json!({"accountId":account,"dir":parent,"page":page,"list":list,"hasMore":has_more});
    if let Some(key) = keyword {
        page["key"] = key.into();
    }
    Ok(page)
}

fn metadata(result: &Value, ids: &[u64], account: &str) -> Result<Value, String> {
    let list = rows(result, ids.len(), |row, id| {
        if id.parse::<u64>().ok().is_none_or(|id| !ids.contains(&id)) {
            return Err("网盘返回了未请求的对象".into());
        }
        let raw = row["path"].as_str().ok_or("网盘对象路径缺失")?;
        let path = percent_decode_str(raw)
            .decode_utf8()
            .ok()
            .filter(|path| path.as_ref() != "/" && valid_path(path))
            .ok_or("网盘对象路径无法核对")?;
        Ok(file(row, id, &path))
    })?;
    let missing: Vec<String> = ids
        .iter()
        .map(u64::to_string)
        .filter(|id| !list.iter().any(|item| item["fs_id"] == *id))
        .collect();
    Ok(json!({"accountId":account,"list":list,"missingIds":missing}))
}

fn rows(
    result: &Value,
    max: usize,
    convert: impl Fn(&Value, &str) -> Result<Value, String>,
) -> Result<Vec<Value>, String> {
    let rows = result["list"]
        .as_array()
        .filter(|items| items.len() <= max)
        .ok_or("网盘对象列表无法核对")?;
    let mut ids = HashSet::new();
    let mut paths = HashSet::new();
    let mut list = Vec::with_capacity(rows.len());
    for row in rows {
        let id = numeric_id(&row["fs_id"])
            .or_else(|| numeric_id(&row["fsid"]))
            .ok_or("网盘对象编号无法核对")?;
        if ["fs_id", "fsid"].into_iter().any(|key| {
            row.get(key)
                .is_some_and(|value| numeric_id(value).as_deref() != Some(id.as_str()))
        }) {
            return Err("网盘对象编号不一致".into());
        }
        let normalized = convert(row, &id)?;
        let path = normalized["path"].as_str().ok_or(FAILURE)?.to_owned();
        if !ids.insert(id) || !paths.insert(path) {
            return Err("网盘列表返回重复对象".into());
        }
        list.push(normalized);
    }
    Ok(list)
}

fn file(raw: &Value, id: &str, path: &str) -> Value {
    let label = path.rsplit('/').next().unwrap_or_default();
    let isdir = number(&raw["isdir"]).filter(|flag| *flag <= 1);
    let size = number(&raw["size"]);
    let category = number(&raw["category"]).filter(|value| (1..=7).contains(value));
    let md5 = raw["md5"]
        .as_str()
        .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()));
    json!({"fs_id":id,"path":path,"server_filename":label,"size":size,"isdir":isdir,"category":category,"md5":md5})
}

#[cfg(test)]
#[test]
fn netdisk_metadata_preserves_large_ids_and_search_scope() {
    let account = "1234";
    let id = "9007199254740999";
    let meta = Query::parse(META, &json!({"fsids":[id,9],"expectedAccountId":account})).unwrap();
    assert!(meta.verify_account("4321").is_err());
    let params=meta.arguments(&json!({"type":"object","properties":{"fsids":{"type":"array","items":{"type":"integer"},"maxItems":10}}})).unwrap();
    assert_eq!(params["fsids"][0], 9007199254740999u64);
    let list = json!({"list":[{"fsid":id,"path":"%2F课程%2F课件","category":6,"size":10,"thumbnail":"https://test.local/object"}]});
    let result = meta.response(&list, account).unwrap();
    assert_eq!(result["list"][0]["path"], "/课程/课件");
    assert_eq!(result["list"][0]["isdir"], Value::Null);
    assert!(result["list"][0].get("thumbnail").is_none());
    assert_eq!(result["missingIds"], json!(["9"]));
    assert!(meta
        .response(&json!({"list":[{"fsid":7,"path":"/课程/文件"}]}), account)
        .is_err());

    let search = Query::parse(
        SEARCH,
        &json!({"dir":"/课程","key":"课件","page":"2","num":"50","expectedAccountId":account}),
    )
    .unwrap();
    let params=search.arguments(&json!({"type":"object","properties":{"dir":{"type":"string"},"key":{"type":"string"},"page":{"type":"string"},"num":{"type":"integer"}}})).unwrap();
    assert_eq!(
        params,
        json!({"dir":"/课程","key":"课件","page":"2","num":50})
    );
    assert!(search
        .response(
            &json!({"list":[{"fsid":7,"path":"/课程/子目录/课件"}]}),
            account
        )
        .is_ok());
    assert!(search
        .response(&json!({"list":[{"fsid":7,"path":"/课程外/课件"}]}), account)
        .is_err());
    assert!(Query::parse(SEARCH, &json!({"key":"课件","page":2})).is_err());
    assert!(Query::parse("file_sharelink_set", &json!({})).is_err());
    let quota = Query::parse(QUOTA, &json!({})).unwrap();
    assert_eq!(
        quota
            .response(&json!({"total":100,"used":80,"free":10}), account)
            .unwrap()["remaining"],
        20
    );
}
