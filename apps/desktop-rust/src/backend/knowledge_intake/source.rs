use super::{timestamp, CONTEXT_LIMIT};
use crate::{
    backend::{lark_status, public_web, research_control::Control},
    workspace::knowledge::ingest::digest,
};
use serde_json::{json, Value};
use std::{
    io::Read,
    process::Command,
    time::{Duration, Instant},
};
use tauri::Url;

pub(super) fn url(value: &Value) -> Result<Option<Url>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let link = value
        .as_str()
        .filter(|link| {
            !link.is_empty()
                && link.len() <= 4000
                && !link.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        })
        .ok_or("来源链接需要 HTTP(S) 地址")?;
    let url = Url::parse(link).map_err(|_| "来源链接格式无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("来源链接仅允许不含认证信息的 HTTP(S) 地址".into());
    }
    Ok(Some(url))
}

pub(super) fn read(original: &str, url: Url) -> Result<Value, String> {
    let result = if url.host_str().is_some_and(lark_status::valid_lark_host) {
        lark(original, url)
    } else {
        public_web::intake_source(original)
    };
    result.map_err(|error| format!("资料读取失败：{error}"))
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn lark_path(url: &Url) -> Result<(&str, &str), String> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.host_str().is_some_and(lark_status::valid_lark_host)
    {
        return Err("请提供飞书新版文档或知识库页面的 HTTPS 链接".into());
    }
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    let parts = path.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        ["", kind @ ("docx" | "wiki"), id] if token(id) => Ok((kind, id)),
        _ => Err("请提供飞书新版文档或知识库页面的 HTTPS 链接".into()),
    }
}

fn lark_json(executable: &str, deadline: Instant, args: &[&str]) -> Result<Value, String> {
    const MAX: usize = 1024 * 1024;
    let mut command = Command::new(executable);
    command
        .args(args)
        .args(["--as", "user", "--format", "json"]);
    let (output, status) =
        Control::default().execute_until(command, b"", Some(deadline), |out| {
            let mut output = Vec::new();
            out.take((MAX + 1) as u64)
                .read_to_end(&mut output)
                .map_err(|_| "飞书正文响应读取失败")?;
            if output.len() > MAX {
                return Err("飞书正文响应超过大小限制".into());
            }
            Ok((output, false))
        })?;
    if !status.success() {
        return Err("飞书读取未成功，请检查个人授权与文档权限".into());
    }
    let value: Value = serde_json::from_slice(&output).map_err(|_| "飞书正文响应格式无效")?;
    if value.get("error").is_some_and(|error| !error.is_null())
        || value
            .get("code")
            .is_some_and(|code| code.as_i64() != Some(0))
        || value["ok"] == false
    {
        return Err("飞书读取未成功，请检查个人授权与文档权限".into());
    }
    Ok(value.get("data").unwrap_or(&value).clone())
}

fn lark_account(executable: &str, deadline: Instant) -> Result<String, String> {
    let value = lark_json(executable, deadline, &["contact", "+get-user"])?;
    value.get("user").unwrap_or(&value)["open_id"]
        .as_str()
        .filter(|id| token(id))
        .map(str::to_owned)
        .ok_or("飞书返回的个人授权身份无效".into())
}

fn lark(original: &str, url: Url) -> Result<Value, String> {
    let (kind, id) = lark_path(&url)?;
    let executable = lark_status::find_lark_cli().ok_or("未找到已配置的飞书命令行工具")?;
    let deadline = Instant::now() + Duration::from_secs(60);
    let account = lark_account(&executable, deadline)?;
    let mut title = None;
    let mut doc = id.to_owned();
    if kind == "wiki" {
        let params = json!({"token":id}).to_string();
        let value = lark_json(
            &executable,
            deadline,
            &["wiki", "spaces", "get_node", "--params", &params],
        )?;
        let node = &value["node"];
        if node["obj_type"] != "docx" {
            return Err("此知识库节点不是可读取的新版飞书文档".into());
        }
        doc = node["obj_token"]
            .as_str()
            .filter(|id| token(id))
            .ok_or("飞书节点的文档编号无效")?
            .to_owned();
        title = node["title"]
            .as_str()
            .filter(|title| !title.trim().is_empty())
            .map(str::to_owned);
    }

    let mut body = String::new();
    let mut offset = 0;
    let mut complete = false;
    for _ in 0..100 {
        let value = lark_json(
            &executable,
            deadline,
            &[
                "docs",
                "+fetch",
                &format!("--doc={doc}"),
                "--offset",
                &offset.to_string(),
                "--limit",
                "100",
            ],
        )?;
        let markdown = value["markdown"]
            .as_str()
            .ok_or("飞书正文缺失，未接收不完整资料")?;
        let has_more = value["has_more"]
            .as_bool()
            .ok_or("飞书分页字段缺失，未接收不完整资料")?;
        if body.len() + markdown.len() > CONTEXT_LIMIT {
            return Err("飞书正文超过 128 KiB 限制".into());
        }
        body.push_str(markdown);
        if let Some(page_title) = value["title"]
            .as_str()
            .filter(|title| !title.trim().is_empty())
        {
            title = Some(page_title.to_owned());
        }
        if !has_more {
            complete = true;
            break;
        }
        offset = value["next_offset"]
            .as_u64()
            .filter(|next| *next > offset)
            .ok_or("飞书分页游标无效，未接收不完整资料")?;
    }
    if !complete || body.trim().is_empty() {
        return Err("飞书正文为空或未在限制内完整读出".into());
    }
    if account != lark_account(&executable, deadline)? {
        return Err("读取期间飞书账号变化，请重新读取".into());
    }
    let mut missing = vec!["owner", "modifiedAt"];
    if title.is_none() {
        missing.insert(0, "title");
    }
    let lower = body.to_ascii_lowercase();
    if ["<image", "<file", "<whiteboard", "<sheet", "<bitable"]
        .iter()
        .any(|tag| lower.contains(tag))
    {
        missing.push("embeddedMediaContent");
    }
    let final_url = format!("{}/{kind}/{id}", url.origin().ascii_serialization());
    let mut source = json!({"kind":"feishu_document","trust":"external_reference",
        "originalUrl":original,"finalUrl":final_url,"documentId":doc,"accountId":account,
        "retrievedAt":timestamp()?,"title":title,"body":body,"sha256":digest(&body),"missingFields":missing});
    if kind == "wiki" {
        source["wikiNodeId"] = id.into();
    }
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentialed_reader_only_accepts_feishu_document_tokens() {
        let path = |raw| {
            let url = Url::parse(raw).unwrap();
            lark_path(&url).map(|(kind, id)| (kind.to_owned(), id.to_owned()))
        };
        assert_eq!(
            path("https://sample.feishu.cn/wiki/AbCd-7/?share=1")
                .unwrap()
                .1,
            "AbCd-7"
        );
        for link in [
            "http://sample.feishu.cn/docx/a",
            "https://sample.feishu.cn.evil.example/docx/a",
            "https://sample.feishu.cn/drive/folder/a",
            "https://sample.feishu.cn/docx/%2f",
            "https://sample.feishu.cn:8090/docx/a",
        ] {
            assert!(path(link).is_err(), "{link}");
        }
        let mut with_login = Url::parse("https://sample.feishu.cn/docx/a").unwrap();
        with_login.set_username("fixture").unwrap();
        assert!(url(&json!(with_login.as_str())).is_err());
    }
}
