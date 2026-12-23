use crate::file_identity::export_directory_is_current;
use super::{address, body, connection, get_yixiaoer, id, read_account_rows, Connection, Reply};
use crate::{
    backend::{
        error, json_response,
        publishing::{
            feishu::ScanSource,
            local::{dir_identity, open_child},
            read_json,
        },
        Backend, Body,
    },
    conversations::is_thread_id,
    workspace::write_record_checked,
};
use cap_std::{ambient_authority, fs::Dir};
use hyper::{Response, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    io,
    path::Path,
    sync::{atomic::Ordering, Arc},
};
use url::Url;

use super::ProjectAnchor;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(in crate::backend::publishing) struct ApprovedCard {
    account_id: String,
    pub(in crate::backend::publishing) sku_id: String,
    name: String,
}

pub(in crate::backend::publishing) fn approved_card(
    app_data: &Path,
    source: &ScanSource,
    record: &str,
    sku: &str,
    account_id: &str,
) -> Result<ApprovedCard, String> {
    if !card_id(sku) || !card_id(account_id) {
        return Err("飞书原商品规格或对应账号无效".into());
    }
    let filename = source.approved_card_filename(record)?;
    let approved = read_approved_card(app_data, &filename)?.ok_or("缺少原记录的商品卡确认记录")?;
    if approved.sku_id != sku || approved.account_id != account_id {
        return Err("商品卡与已确认的账号或规格不一致，请核对原预览".into());
    }
    Ok(approved)
}

fn card_facts(app_data: &Path, create: bool) -> Result<Option<Dir>, String> {
    let root = Dir::open_ambient_dir(app_data, ambient_authority())
        .map_err(|_| "商品卡确认目录无法读取")?;
    if !export_directory_is_current(app_data, &dir_identity(&root)?) {
        return Err("商品卡确认目录已变化".into());
    }
    let Some(zhifa) = open_child(&root, "zhifa", create)? else {
        return Ok(None);
    };
    open_child(&zhifa, "publish-facts", create)
}

pub(in crate::backend::publishing) fn read_approved_card(
    app_data: &Path,
    filename: &str,
) -> Result<Option<ApprovedCard>, String> {
    let Some(facts) = card_facts(app_data, false)? else {
        return Ok(None);
    };
    let card: Option<ApprovedCard> = read_json(Some(&facts), filename)?;
    if !export_directory_is_current(
        &app_data.join("zhifa/publish-facts"),
        &dir_identity(&facts)?,
    ) {
        return Err("商品卡确认目录已变化".into());
    }
    if card.as_ref().is_some_and(|card| {
        !card_id(&card.account_id)
            || !card_id(&card.sku_id)
            || card.name.trim().is_empty()
            || card.name.encode_utf16().count() > 500
    }) {
        return Err("原商品卡确认记录无效".into());
    }
    Ok(card)
}

pub(in crate::backend::publishing) fn save_approved_card(
    app_data: &Path,
    filename: &str,
    card: &ApprovedCard,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    let facts = card_facts(app_data, true)?.ok_or("商品卡确认目录无法建立")?;
    let identity = dir_identity(&facts)?;
    let current = || {
        guard()?;
        if !export_directory_is_current(&app_data.join("zhifa/publish-facts"), &identity) {
            return Err("商品卡确认目录已变化".into());
        }
        Ok::<_, String>(())
    };
    current()?;
    if let Some(saved) = read_approved_card(app_data, filename)? {
        current()?;
        return if saved == *card {
            Ok(())
        } else {
            Err("原记录已有其他商品卡确认，已保留".into())
        };
    }
    let bytes = serde_json::to_vec(card).map_err(|_| "商品卡确认记录无法编码")?;
    let saved = write_record_checked(&facts, filename, &bytes, None, || {
        current().map_err(io::Error::other)
    });
    current()?;
    if read_approved_card(app_data, filename)?.as_ref() == Some(card) {
        return Ok(());
    }
    saved.map_err(|_| "商品卡确认记录保存未完成")?;
    Err("商品卡确认记录未能回读".into())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::publishing) struct CardSelection {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "card_selection_text"
    )]
    sku_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "card_selection_text"
    )]
    keyword: Option<String>,
}

fn card_selection_text<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(in crate::backend::publishing) enum CardQuery {
    Sku(String),
    Keyword(String),
}

impl CardSelection {
    pub(in crate::backend::publishing) fn query(&self, topic: &str) -> Result<CardQuery, String> {
        match (&self.sku_id, &self.keyword) {
            (Some(_), Some(_)) => Err("商品卡只能指定一种匹配方式".into()),
            (Some(id), None) if card_id(id) => Ok(CardQuery::Sku(id.clone())),
            (Some(_), None) => Err("请提供有效的商品规格 ID".into()),
            (None, keyword) => {
                let input = keyword.as_deref().unwrap_or(topic);
                let name = input.trim();
                if name.is_empty() || !valid_text(input, 200) {
                    return Err("请提供有效的商品名称或笔记主题".into());
                }
                Ok(CardQuery::Keyword(name.to_owned()))
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProductQuery {
    project_id: String,
    account_name: String,
    #[serde(default)]
    keyword: String,
    #[serde(default)]
    cursor: String,
    product_id: Option<String>,
    #[serde(default)]
    publish_type: Option<String>,
}

impl ProductQuery {
    fn parse(uri: &Uri) -> Result<Self, String> {
        let encoded = uri
            .query()
            .filter(|query| query.len() <= 24_000)
            .ok_or("商品查询参数缺失或超限")?;
        let url =
            Url::parse(&format!("http://127.0.0.1/?{encoded}")).map_err(|_| "商品查询参数无效")?;
        let mut fields = Map::new();
        for (key, value) in url.query_pairs() {
            if fields
                .insert(key.into_owned(), Value::String(value.into_owned()))
                .is_some()
            {
                return Err("商品查询参数重复".into());
            }
        }
        Self::from_fields(fields)
    }

    fn from_fields(fields: Map<String, Value>) -> Result<Self, String> {
        let mut input: Self =
            serde_json::from_value(Value::Object(fields)).map_err(|_| "商品查询参数无效")?;
        if !is_thread_id(&input.project_id)
            || !valid_text(&input.account_name, 200)
            || input.account_name.trim().is_empty()
            || !valid_text(&input.keyword, 200)
            || !valid_text(&input.cursor, 2000)
            || input
                .product_id
                .as_deref()
                .is_some_and(|value| !card_id(value))
            || input
                .publish_type
                .as_deref()
                .is_some_and(|value| !matches!(value, "imageText" | "video"))
        {
            return Err("商品查询账号或搜索参数无效".into());
        }
        input.account_name = input.account_name.trim().to_owned();
        input.keyword = input.keyword.trim().to_owned();
        Ok(input)
    }
}

#[allow(dead_code)]
pub(in crate::backend::publishing) fn scoped_products(
    backend: &Backend,
    project: &str,
    mut fields: Map<String, Value>,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if fields.insert("projectId".into(), json!(project)).is_some() {
        return Err("商品查询工作区由原会话提供".into());
    }
    let input = ProductQuery::from_fields(fields)?;
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let authorized = || {
        active()?;
        if !anchor.current(backend, project) {
            return Err("原发布工作区已变化".to_owned());
        }
        let (_, revision, bindings) = super::saved_authorization(&anchor.open_directory()?)?;
        let account = bindings["xiaohongshu"][&input.account_name].as_str()
            .ok_or("该小红书账号未在当前发布工作区授权")?;
        Ok((revision, account.to_string()))
    };
    let (revision, account) = authorized()?;
    let result = query_checked(backend, &input, active)?;
    if result["account"]["id"] != account || authorized()? != (revision, account) {
        return Err("原商品查询账号授权已变化，请重新选择".into());
    }
    Ok(result)
}

fn valid_text(value: &str, limit: usize) -> bool {
    value.encode_utf16().count() <= limit && !value.chars().any(char::is_control)
}

fn card_id(value: &str) -> bool {
    id(value) && value.len() <= 128
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    let input = match ProductQuery::parse(uri) {
        Ok(input) => input,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    match tokio::task::spawn_blocking(move || query(&backend, &input)).await {
        Ok(Ok(data)) => {
            let mut reply = json_response(StatusCode::OK, data);
            reply.headers_mut().insert(
                hyper::header::CACHE_CONTROL,
                hyper::header::HeaderValue::from_static("private, no-store"),
            );
            reply
        }
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::BAD_GATEWAY, "蚁小二商品查询未完成"),
    }
}

fn query(backend: &Backend, input: &ProductQuery) -> Result<Value, String> {
    query_checked(backend, input, &|| Ok(()))
}

fn query_checked(
    backend: &Backend,
    input: &ProductQuery,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let anchor = ProjectAnchor::open(backend, &input.project_id).map_err(|(_, message)| message)?;
    let selected = connection(backend)?;
    let current = || -> Result<(), String> {
        active()?;
        if backend.closing.load(Ordering::Acquire)
            || !anchor.current(backend, &input.project_id)
            || connection(backend)? != selected
        {
            return Err("发布工作区或蚁小二连接已变化，请重新查询".into());
        }
        Ok(())
    };
    current()?;
    let answer = lookup(&selected, input, |url, key| {
        current()?;
        get_yixiaoer(url, key)
    });
    current()?;
    answer
}

fn checked_account_id(
    selected: &Connection,
    account_name: &str,
    get: &impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<String, String> {
    let rows = read_account_rows(selected, get)?;
    let mut matching = rows.iter().filter(|row| {
        row["platformName"] == "小红书" && row["platformAccountName"] == account_name
    });
    let account = matching
        .next()
        .filter(|_| matching.next().is_none())
        .ok_or("请填写唯一匹配的已连接小红书账号昵称")?;
    let account_id = super::json_id(&account["id"])
        .filter(|value| card_id(value))
        .ok_or("蚁小二发布账号编号无效")?;
    let status = account
        .get("status")
        .filter(|status| !status.is_null())
        .unwrap_or(&account["loginStatus"]);
    let status_ok = *status == 1 || *status == "1";
    if !status_ok
        || account["isFreeze"] == true
        || account["frozen"] == true
        || account["isOperate"] == false
        || account["operable"] == false
        || account["authenticated"] == false
    {
        return Err("该小红书账号当前受限，请在工作台核对".into());
    }
    Ok(account_id.to_owned())
}

fn lookup(
    selected: &Connection,
    input: &ProductQuery,
    get: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Value, String> {
    let account_id = checked_account_id(selected, &input.account_name, &get)?;
    let base = format!("/api/platform-accounts/{account_id}");
    let entitlements = address(&format!("{base}/entitlements"))?;
    let mut goods = address(&format!("{base}/goods"))?;
    if !input.keyword.is_empty() || !input.cursor.is_empty() {
        let mut params = goods.query_pairs_mut();
        if !input.keyword.is_empty() {
            params.append_pair("keyWord", &input.keyword);
        }
        if !input.cursor.is_empty() {
            params.append_pair("nextPage", &input.cursor);
        }
    }
    let page = get(&goods, &selected.key).and_then(body).ok();
    let products = page.as_ref().and_then(product_rows);
    if checked_account_id(selected, &input.account_name, &get)? != account_id {
        return Err("查询期间原发布账号已变化，请重新选择".into());
    }
    let item = if let Some(product) = &input.product_id {
        Some(
            products
                .as_ref()
                .ok_or("蚁小二商品列表读取失败，无法预览商品卡")?
                .iter()
                .find(|item| item["id"] == *product)
                .ok_or("所选商品不在该账号当前的商品查询结果中，请重新选择")?,
        )
    } else {
        None
    };
    let entitlement = get(&entitlements, &selected.key).and_then(body);
    let can_attach = entitlement
        .as_ref()
        .ok()
        .and_then(|data| data["shopping_cart"].as_bool());
    let target = json!({"id":account_id,"name":input.account_name});
    if let Some(item) = item {
        match can_attach {
            Some(true) => (),
            Some(false) => return Err("该小红书账号未开通商品挂载权限".into()),
            None => return Err("未能核实该账号的商品挂载权限".into()),
        }
        let preview_type = input.publish_type.as_deref().unwrap_or("imageText");
        return Ok(
            json!({"account":target,"canAttach":true,"preview":{"platform":"小红书","publishType":preview_type, "accountForms":[{"platformAccountId":account_id,"contentPublishForm":{"shopping_cart":[item]}}]}}),
        );
    }
    let next = page
        .as_ref()
        .and_then(|data| data["nextPage"].as_str())
        .filter(|cursor| valid_text(cursor, 2000))
        .unwrap_or_default();
    Ok(json!({"account":target,"canAttach":can_attach,"goods":products,"nextPage":next}))
}

fn product_rows(value: &Value) -> Option<Vec<Value>> {
    Some(
        product_items(value)?
            .iter()
            .map(|item| {
                json!({
                    "id": item["yixiaoerId"], "name":item["yixiaoerName"],
                })
            })
            .collect(),
    )
}

fn product_items(value: &Value) -> Option<&[Value]> {
    let rows = value.as_array().or_else(|| value["list"].as_array())?;
    let mut seen = HashSet::new();
    rows.iter()
        .all(|item| {
            item["yixiaoerId"]
                .as_str()
                .is_some_and(|id| card_id(id) && seen.insert(id))
                && item["yixiaoerName"].as_str().is_some_and(|name| {
                    name.encode_utf16().count() <= 500 && !name.trim().is_empty()
                })
        })
        .then_some(rows.as_slice())
}

pub(in crate::backend::publishing) fn preview_card(
    backend: &Backend,
    account: &str,
    expected_id: &str,
    query: &CardQuery,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<ApprovedCard, String> {
    let selected = connection(backend)?;
    let current = || -> Result<(), String> {
        guard()?;
        if connection(backend)? != selected {
            return Err("蚁小二连接已变化，请重新预览".into());
        }
        Ok(())
    };
    let item = resolve_item(&selected, account, expected_id, query, |url, key| {
        current()?;
        get_yixiaoer(url, key)
    })?;
    current()?;
    Ok(ApprovedCard {
        account_id: expected_id.to_owned(),
        sku_id: item["yixiaoerId"]
            .as_str()
            .ok_or("商品规格编号无效")?
            .to_owned(),
        name: item["yixiaoerName"]
            .as_str()
            .ok_or("商品规格名称无效")?
            .to_owned(),
    })
}

pub(super) fn resolve_for_submission(
    selected: &Connection,
    account: &str,
    approved: &ApprovedCard,
    get: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Value, String> {
    let item = resolve_item(
        selected,
        account,
        &approved.account_id,
        &CardQuery::Sku(approved.sku_id.clone()),
        get,
    )?;
    if item["yixiaoerName"] != approved.name {
        return Err("商品卡名称已变化，请重新核对商品".into());
    }
    Ok(item)
}

fn normalize_product_name(value: &str) -> String {
    icu_normalizer::ComposingNormalizer::new_nfkc()
        .normalize(value)
        .to_lowercase()
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '\u{feff}')
        .collect()
}

fn resolve_item(
    selected: &Connection,
    account: &str,
    expected_id: &str,
    query: &CardQuery,
    get: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Value, String> {
    let id = checked_account_id(selected, account, &get)?;
    if id != expected_id {
        return Err("商品卡对应的发布账号已变化".into());
    }
    let base = format!("/api/platform-accounts/{id}");
    let entitlements = address(&format!("{base}/entitlements"))?;
    match body(get(&entitlements, &selected.key)?)?["shopping_cart"].as_bool() {
        Some(true) => (),
        Some(false) => return Err("该小红书账号未开通商品挂载权限".into()),
        None => return Err("无法核实该账号的商品挂载权限".into()),
    }
    let goods = address(&format!("{base}/goods"))?;
    let mut cursor = String::new();
    let mut seen_cursors = HashSet::new();
    let mut seen_items = HashSet::new();
    let (keyword, normalized) = match query {
        CardQuery::Keyword(word) => (word.as_str(), normalize_product_name(word)),
        CardQuery::Sku(_) => ("", String::new()),
    };
    if !keyword.is_empty() && normalized.is_empty() {
        return Err("请提供有效的商品名称".into());
    }
    let mut exact = Vec::new();
    let mut similar = Vec::new();
    for _ in 0..30 {
        let mut url = goods.clone();
        if !keyword.is_empty() {
            url.query_pairs_mut().append_pair("keyWord", keyword);
        }
        if !cursor.is_empty() {
            url.query_pairs_mut().append_pair("nextPage", &cursor);
        }
        let page = body(get(&url, &selected.key)?)?;
        let items = product_items(&page).ok_or("蚁小二可挂商品列表格式无效")?;
        for item in items {
            let sku = item["yixiaoerId"].as_str().ok_or("商品规格编号无效")?;
            if !seen_items.insert(sku.to_owned()) {
                return Err("蚁小二商品列表分页重复，请重新核对".into());
            }
        }
        let next = match &page["nextPage"] {
            Value::Null => "",
            Value::String(next) if valid_text(next, 2000) => next,
            _ => return Err("蚁小二商品分页信息无效".into()),
        };
        if !next.is_empty() && !seen_cursors.insert(next.to_owned()) {
            return Err("蚁小二商品列表分页未推进，请重新核对".into());
        }
        for item in items {
            if let CardQuery::Sku(sku) = query {
                if item["yixiaoerId"] == *sku {
                    return Ok(item.clone());
                }
            } else {
                let name = normalize_product_name(
                    item["yixiaoerName"].as_str().ok_or("商品规格名称无效")?,
                );
                if name == normalized {
                    exact.push(item.clone());
                } else if name.contains(&normalized) {
                    similar.push(item.clone());
                }
            }
        }
        if next.is_empty() {
            let matches = if exact.is_empty() { similar } else { exact };
            return match matches.as_slice() {
                [item] => Ok(item.clone()),
                [] => Err("该账号的可挂商品中找不到指定商品".into()),
                _ => Err("找到多个同名或相近商品，请确认要挂的商品".into()),
            };
        }
        cursor = next.to_owned();
    }
    Err("蚁小二商品列表达到读取上限，请重新核对".into())
}

#[cfg(test)]
#[test]
fn import_product_card_matches_one_exact_spec_and_preserves_the_existing_fact() {
    let selected = Connection {
        team: "fixture-team".into(),
        key: "fixture".into(),
        generation: 7,
    };
    let query = serde_json::from_value::<CardSelection>(json!({})).unwrap();
    assert_eq!(
        query.query("  样例 A  ").unwrap(),
        CardQuery::Keyword("样例 A".into())
    );
    assert!(serde_json::from_value::<CardSelection>(json!({"skuId":null})).is_err());
    let conflicting =
        serde_json::from_value::<CardSelection>(json!({"skuId":"sku-1","keyword":"样例"})).unwrap();
    assert!(conflicting.query("主题").is_err());
    let duplicate_exact = std::cell::Cell::new(false);
    let fixture = |url: &Url, _: &str| {
        let data = match url.path() {
            "/api/teams" => json!([{"id":"fixture-team"}]),
            "/api/v2/platform/accounts" => json!({"data":[{"id":"account-1","status":1,
                "platformName":"小红书","platformAccountName":"样例号"}],"totalSize":1}),
            "/api/platform-accounts/account-1/entitlements" => json!({"shopping_cart":true}),
            "/api/platform-accounts/account-1/goods" => {
                let args = url.query_pairs().collect::<MapForTest>();
                assert_eq!(
                    args.get("keyWord").map(|value| value.as_ref()),
                    Some("样例 A")
                );
                if args.contains_key("nextPage") {
                    json!({"list":[{"yixiaoerId":"sku-2","yixiaoerName":"样例 Ａ"}],"nextPage":""})
                } else {
                    json!({"list":[{"yixiaoerId":"sku-1","yixiaoerName":
                        if duplicate_exact.get() {"样例a"} else {"样例 A 全套"}}],"nextPage":"2"})
                }
            }
            _ => panic!("unexpected fixture route"),
        };
        Ok(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":data}),
        })
    };
    type MapForTest<'a> =
        std::collections::HashMap<std::borrow::Cow<'a, str>, std::borrow::Cow<'a, str>>;
    let query = query.query("样例 A").unwrap();
    let item = resolve_item(&selected, "样例号", "account-1", &query, fixture).unwrap();
    assert_eq!(item["yixiaoerId"], "sku-2");
    duplicate_exact.set(true);
    assert!(
        resolve_item(&selected, "样例号", "account-1", &query, fixture)
            .unwrap_err()
            .contains("多个")
    );
    assert!(
        resolve_item(&selected, "样例号", "other-account", &query, fixture)
            .unwrap_err()
            .contains("账号已变化")
    );

    let data = tempfile::tempdir().unwrap();
    let app_data = dunce::canonicalize(data.path()).unwrap();
    let source = ScanSource::fixture();
    let record = "rec-fixture";
    let filename = source.approved_card_filename(record).unwrap();
    let card = ApprovedCard {
        account_id: "account-1".into(),
        sku_id: "sku-2".into(),
        name: "样例 Ａ".into(),
    };
    assert_eq!(read_approved_card(&app_data, &filename).unwrap(), None);
    save_approved_card(&app_data, &filename, &card, &|| Ok(())).unwrap();
    save_approved_card(&app_data, &filename, &card, &|| Ok(())).unwrap();
    let other = ApprovedCard {
        sku_id: "sku-1".into(),
        ..card.clone()
    };
    assert!(save_approved_card(&app_data, &filename, &other, &|| Ok(())).is_err());
    assert_eq!(
        approved_card(&app_data, &source, record, "sku-2", "account-1").unwrap(),
        card
    );
    assert!(approved_card(&app_data, &source, "other-record", "sku-2", "account-1").is_err());
}

#[cfg(test)]
#[test]
fn submission_uses_only_the_approved_specification_and_original_account() {
    use std::cell::Cell;
    let profile = Connection {
        team: "team-a".into(),
        key: "fixture-key".into(),
        generation: 1,
    };
    let approved = ApprovedCard {
        account_id: "author-a".into(),
        sku_id: "sku-2".into(),
        name: "样例商品".into(),
    };
    let permission = Cell::new(true);
    let names_changed = Cell::new(false);
    let repeats = Cell::new(false);
    let pages = Cell::new(0);
    let get = |url: &Url, _: &str| {
        let data = match url.path() {
            "/api/teams" => json!([{"id":"team-a"}]),
            "/api/v2/platform/accounts" => {
                json!({"totalSize":1,"data":[{"id":"author-a","teamId":"team-a","platformName":"小红书","platformAccountName":"Fixture","status":1}]})
            }
            "/api/platform-accounts/author-a/entitlements" => {
                json!({"shopping_cart":permission.get()})
            }
            "/api/platform-accounts/author-a/goods" => {
                pages.set(pages.get() + 1);
                match url.query() {
                    None => {
                        json!({"list":[{"yixiaoerId":"sku-1","yixiaoerName":"其他商品"}],"nextPage":"page+2"})
                    }
                    Some("nextPage=page%2B2") if repeats.get() => {
                        json!({"list":[],"nextPage":"page+2"})
                    }
                    Some("nextPage=page%2B2") => {
                        json!({"list":[{"yixiaoerId":"sku-2","yixiaoerName":if names_changed.get() {"改名"} else {"样例商品"},"providerOnly":"preserved"}],"nextPage":""})
                    }
                    other => panic!("商品查询参数异常：{other:?}"),
                }
            }
            other => panic!("查到意外接口：{other}"),
        };
        Ok(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":data}),
        })
    };
    let raw = resolve_for_submission(&profile, "Fixture", &approved, get).unwrap();
    assert_eq!(raw["providerOnly"], "preserved");
    assert_eq!(raw["yixiaoerId"], approved.sku_id);
    assert_eq!(pages.get(), 2);
    names_changed.set(true);
    assert!(resolve_for_submission(&profile, "Fixture", &approved, get).is_err());
    repeats.set(true);
    assert!(resolve_for_submission(&profile, "Fixture", &approved, get).is_err());
    let pages_before = pages.get();
    permission.set(false);
    assert!(resolve_for_submission(&profile, "Fixture", &approved, get).is_err());
    assert_eq!(pages.get(), pages_before);
    let wrong = ApprovedCard {
        account_id: "author-b".into(),
        ..approved
    };
    assert!(resolve_for_submission(&profile, "Fixture", &wrong, get).is_err());
    assert_eq!(pages.get(), pages_before);
}

#[cfg(test)]
#[test]
fn yixiaoer_product_cards_preview_only_the_current_accounts_goods() {
    use std::cell::{Cell, RefCell};
    let project = "10111213-1415-4617-8819-202122232425";
    let uri: Uri = format!("/api/zhifa/yixiaoer/product-cards?projectId={project}&accountName=Fixture&keyword=A%26B&cursor=page%2B1").parse().unwrap();
    let mut input = ProductQuery::parse(&uri).unwrap();
    let profile = Connection {
        team: "team-a".into(),
        key: "fixture-key".into(),
        generation: 1,
    };
    let permission = Cell::new(true);
    let move_after_goods = Cell::new(false);
    let moved = Cell::new(false);
    let calls = RefCell::new(Vec::new());
    let get = |url: &Url, _key: &str| {
        assert_eq!(url.host_str(), Some("www.yixiaoer.cn"));
        calls.borrow_mut().push(url.path().to_owned());
        let data = match url.path() {
            "/api/teams" => json!([{"id":"team-a"},{"id":"team-b"}]),
            "/api/v2/platform/accounts" => json!({"totalSize":2,"data":[
                {"id":"author-a","teamId":if moved.get() {"team-b"} else {"team-a"},"platformName":"小红书","platformAccountName":"Fixture","status":1},
                {"id":"author-b","teamId":"team-b","platformName":"小红书","platformAccountName":"Fixture","status":1}
            ]}),
            "/api/platform-accounts/author-a/entitlements" => {
                json!({"shopping_cart":permission.get()})
            }
            "/api/platform-accounts/author-a/goods" => {
                moved.set(move_after_goods.get());
                assert_eq!(url.query(), Some("keyWord=A%26B&nextPage=page%2B1"));
                json!({"list":[{"yixiaoerId":"product-a","yixiaoerName":"样例商品","providerOnly":"discard"}],"nextPage":"next"})
            }
            other => panic!("查到意外接口：{other}"),
        };
        Ok(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":data}),
        })
    };
    let listed = lookup(&profile, &input, get).unwrap();
    assert_eq!(
        calls.borrow().last().unwrap(),
        "/api/platform-accounts/author-a/entitlements"
    );
    let card = json!({"id":"product-a","name":"样例商品"});
    assert_eq!(listed["goods"], json!([card]));
    assert_eq!(listed["nextPage"], "next");
    input.product_id = Some("product-a".into());
    let preview = lookup(&profile, &input, get).unwrap();
    let form = &preview["preview"]["accountForms"][0];
    assert_eq!(preview["preview"]["publishType"], "imageText");
    assert_eq!(form["platformAccountId"], "author-a");
    assert_eq!(form["contentPublishForm"]["shopping_cart"], json!([card]));
    input.publish_type = Some("video".into());
    let video_preview = lookup(&profile, &input, get).unwrap();
    assert_eq!(video_preview["preview"]["publishType"], "video");
    assert_eq!(
        video_preview["preview"]["accountForms"][0]["contentPublishForm"]["shopping_cart"],
        json!([card])
    );
    input.publish_type = None;
    input.product_id = Some("other".into());
    assert!(lookup(&profile, &input, get).is_err());
    input.product_id = Some("product-a".into());
    permission.set(false);
    assert!(lookup(&profile, &input, get).is_err());
    permission.set(true);
    move_after_goods.set(true);
    assert!(lookup(&profile, &input, get).is_err());
}
