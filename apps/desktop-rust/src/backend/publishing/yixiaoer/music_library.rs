use super::{accounts, address, body, connection, get_yixiaoer, id, Backend, Reply};
use crate::backend::publishing::settings_routes::Action;
use serde_json::{json, Value};
use tauri::Url;

pub(in crate::backend::publishing) fn run(backend: &Backend, project: &str, action: Action, input: &Value) -> Result<Value, String> {
    let account = input["accountId"].as_str().filter(|value| id(value)).ok_or("抖音账号编号无效")?;
    let profile = connection(backend)?;
    let allowed = accounts(backend, project).map_err(|(_, error)| error)?;
    if !allowed["accounts"].as_array().is_some_and(|rows| rows.iter().any(|row| {
        row["id"] == account && matches!(row["platformName"].as_str(), Some("douyin" | "抖音"))
    })) {
        return Err("请选择已连接的抖音账号".into());
    }
    music(account, action, input, |url| {
        if connection(backend)? != profile { return Err("蚁小二连接已变化".into()); }
        let received = get_yixiaoer(url, &profile.key)?;
        if connection(backend)? != profile { return Err("蚁小二连接已变化".into()); }
        Ok(received)
    })
}

fn input_text<'a>(data: &'a Value, label: &str) -> Result<&'a str, String> {
    let value = &data[label];
    if value.is_null() {
        return Ok("");
    }
    value.as_str().filter(|text| text.len() <= 2000 && !text.chars().any(char::is_control))
        .ok_or_else(|| "音乐查询参数无效".into())
}

fn music(account: &str, action: Action, input: &Value, read: impl FnOnce(&Url) -> Result<Reply, String>) -> Result<Value, String> {
    let path = format!("/api/platform-accounts/{account}/music");
    let mut url = address(&path)?;
    match action {
        Action::Categories => url.set_path(&format!("{path}/category")),
        Action::Library => {
            let category_id = input_text(input, "categoryId")?;
            let category_name = input_text(input, "categoryName")?;
            if category_id.trim().is_empty() != category_name.trim().is_empty() {
                return Err("音乐榜单的分类 ID 与名称须成对提供".into());
            }
            let mut query = url.query_pairs_mut();
            if category_id.trim().is_empty() {
                query.append_pair("keyWord", input_text(input, "keyword")?);
            } else {
                query.append_pair("categoryId", category_id).append_pair("categoryName", category_name);
            }
            let next = input_text(input, "nextPage")?;
            if !next.is_empty() { query.append_pair("nextPage", next); }
        }
        Action::Validate => {
            let text = input_text(&input["music"], "text")?;
            if text.trim().is_empty() {
                return Ok(json!({"valid":false,"reason":"未设置默认配乐"}));
            }
            url.query_pairs_mut().append_pair("keyWord", text);
        }
        Action::TestConnection => return Err("配乐查询类型无效".into()),
    }
    let data = body(read(&url)?)?;
    let payload = data.get("data").unwrap_or(&data);
    let rows = payload.as_array().or_else(|| payload["dataList"].as_array()).ok_or("音乐库返回无效")?;
    if !rows.iter().all(|row| ["yixiaoerId", "yixiaoerName"].into_iter()
        .all(|field| row[field].as_str().is_some_and(|value| !value.trim().is_empty()))) {
        return Err("音乐列表返回格式异常".into());
    }
    match action {
        Action::Categories => Ok(json!(rows)),
        Action::Library => {
            let next = payload["nextPage"].as_str().filter(|value| !value.is_empty()).map(str::to_owned)
                .or_else(|| payload["nextPage"].as_u64().filter(|value| *value != 0).map(|value| value.to_string()));
            Ok(json!({"list":rows,"nextPage":next}))
        }
        Action::Validate => {
            let text = input_text(&input["music"], "text")?;
            let exact = rows.iter().find(|row| {
                let candidate = row["yixiaoerName"].as_str().unwrap_or_default();
                row["yixiaoerId"] == input["music"]["id"] || candidate.contains(text) || text.contains(candidate)
            });
            Ok(exact.map_or_else(|| json!({"valid":false,"reason":"当前默认配乐在官方音乐库中未命中"}),
                |row| json!({"valid":true,"music":{"id":row["yixiaoerId"],"text":row["yixiaoerName"]}})))
        }
        Action::TestConnection => unreachable!(),
    }
}

#[cfg(test)]
#[test]
fn restores_music_category_pagination_and_original_selection_contract() {
    let response = |_: &Url| Ok(Reply { status:200, data:json!({"code":0,"data":{
        "dataList":[{"yixiaoerId":"same-music","yixiaoerName":"轻音乐"}], "nextPage":2
    }}) });
    let categories = music("account", Action::Categories, &json!({}), |url| {
        assert_eq!(url.path(), "/api/platform-accounts/account/music/category");
        response(url)
    }).unwrap();
    assert_eq!(categories[0]["yixiaoerName"], "轻音乐");
    let page = music("account", Action::Library, &json!({"categoryId":"rank","categoryName":"榜单","nextPage":"2"}), |url| {
        assert!(url.query().unwrap().contains("nextPage=2"));
        response(url)
    }).unwrap();
    assert_eq!(page["nextPage"], "2");
    let validation = music("account", Action::Validate, &json!({"music":{"id":"same-music","text":"轻音乐"}}), response).unwrap();
    assert_eq!(validation["valid"], true);
    assert_eq!(validation["music"]["id"], "same-music");
}
