use super::{
    account, address, connection, get_yixiaoer, id, read_account_rows, read_settings_root, truthy,
    Backend, Connection, Reply,
};
use crate::backend::publishing::feishu::{
    submit_yixiaoer, upload_yixiaoer_asset, valid_yixiaoer_upload, Platform,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use tauri::Url;
use uuid::Uuid;

mod music;
pub(in crate::backend::publishing) use music::Choice as MusicChoice;

pub(in crate::backend::publishing) struct Sender {
    profile: Connection,
    client: Option<String>,
    account_id: String,
    author_id: String,
    platform: Platform,
}

#[derive(Serialize)]
pub(in crate::backend::publishing) struct Media {
    key: String,
    size: usize,
    width: u32,
    height: u32,
    format: &'static str,
}

impl Sender {
    pub(in crate::backend::publishing) fn authorize(
        backend: &Backend,
        platform: Platform,
        account_id: &str,
        alias: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Self, String> {
        if !id(account_id) {
            return Err("原发布账号编号无效".into());
        }
        let mut sender = Self {
            profile: connection(backend)?,
            client: master_client(&backend.engine.app_data)?,
            account_id: account_id.to_owned(),
            author_id: String::new(),
            platform,
        };
        sender.author_id = sender.read_author(backend, alias, guard)?;
        Ok(sender)
    }

    pub(in crate::backend::publishing) fn approval_identity(&self) -> (&str, &str, Option<&str>) {
        (&self.author_id, &self.profile.team, self.client.as_deref())
    }

    pub(in crate::backend::publishing) fn current(&self, backend: &Backend) -> Result<(), String> {
        if connection(backend)? != self.profile
            || master_client(&backend.engine.app_data)? != self.client
        {
            return Err("蚁小二连接或发布主机设置已变化".into());
        }
        Ok(())
    }

    pub(in crate::backend::publishing) fn verify_account(
        &self,
        backend: &Backend,
        alias: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        if self.read_author(backend, alias, guard)? != self.author_id {
            return Err("原平台账号身份已变化，请重新核对".into());
        }
        Ok(())
    }

    fn read_author(
        &self,
        backend: &Backend,
        alias: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<String, String> {
        let request = |url: &Url, key: &str| {
            guard()?;
            self.current(backend)?;
            get_yixiaoer(url, key)
        };
        let rows = read_account_rows(&self.profile, request)?;
        let account = validate_account(&rows, self.platform, &self.account_id, alias)?;
        let author = if let Some(author) = super::json_id(&account["platformAuthorId"]) {
            author
        } else {
            // The v2 listing can omit the platform UID. Recheck the same account on the older listing.
            let legacy = super::read_account_rows_from(
                &self.profile,
                "/api/platform-accounts",
                |url, key| {
                    let mut url = url.clone();
                    if url.path() == "/api/platform-accounts" {
                        url.query_pairs_mut()
                            .append_pair("platform", self.platform.name())
                            .append_pair("loginStatus", "1");
                    }
                    request(&url, key)
                },
            )?;
            let account = validate_account(&legacy, self.platform, &self.account_id, alias)?;
            super::json_id(&account["platformAuthorId"]).ok_or("蚁小二缺少原平台账号身份")?
        };
        guard()?;
        self.current(backend)?;
        Ok(author)
    }

    pub(in crate::backend::publishing) fn upload(
        &self,
        backend: &Backend,
        mime: &str,
        bytes: &[u8],
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Media, String> {
        let (format, file_type) = match mime {
            "image/png" => ("png", image::ImageFormat::Png),
            "image/jpeg" => ("jpg", image::ImageFormat::Jpeg),
            "image/webp" => ("webp", image::ImageFormat::WebP),
            _ => return Err("蚁小二图文仅支持 PNG、JPEG 和 WebP".into()),
        };
        let reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), file_type);
        let (width, height) = reader
            .into_dimensions()
            .map_err(|_| "发布图片尺寸无法核对")?;
        crate::media::check_image_size(width, height)?;
        let mut url = address("/api/storages/cloud-publish/upload-url")?;
        url.query_pairs_mut()
            .append_pair("fileName", &format!("{}.{format}", Uuid::new_v4()))
            .append_pair("fileSize", &bytes.len().to_string())
            .append_pair("contentType", mime);
        guard()?;
        self.current(backend)?;
        let (remote, key) = upload_ticket(get_yixiaoer(&url, &self.profile.key)?)?;
        guard()?;
        self.current(backend)?;
        upload_yixiaoer_asset(&backend.engine.app_data, &remote, bytes, mime)?;
        Ok(Media {
            key,
            format,
            width,
            height,
            size: bytes.len(),
        })
    }

    pub(in crate::backend::publishing) fn post_once(&self, payload: &Value) -> Option<String> {
        let url = address("/api/taskSets/v2").ok()?;
        remote_task_id(submit_yixiaoer(&url, &self.profile.key, payload).ok()?)
    }

    pub(in crate::backend::publishing) fn payload(
        &self,
        title: &str,
        description: &str,
        tags: &[&str],
        media: &[Media],
        music: Option<&music::Track>,
    ) -> Result<Value, String> {
        build_payload(
            self.platform,
            &self.account_id,
            self.client.as_deref(),
            title,
            description,
            tags,
            media,
            music,
        )
    }
}

fn master_client(app_data: &Path) -> Result<Option<String>, String> {
    let (settings, _) = read_settings_root(app_data)?;
    let zhifa = &settings["integrations"]["zhifa"];
    if zhifa["schedule"]["isMasterPublisher"] != true {
        return Err("请在发布设置中先启用本机为发布主机".into());
    }
    match &zhifa["yixiaoer"]["clientId"] {
        Value::Null => Ok(None),
        Value::String(client) if client.is_empty() => Ok(None),
        Value::String(client) if id(client) => Ok(Some(client.clone())),
        _ => Err("蚁小二客户端编号无效".into()),
    }
}

fn validate_account<'a>(
    rows: &'a [Value],
    platform: Platform,
    account_id: &str,
    alias: &str,
) -> Result<&'a Value, String> {
    let original = rows
        .iter()
        .find(|row| super::json_id(&row["id"]).as_deref() == Some(account_id))
        .ok_or("当前蚁小二团队未包含原发布账号")?;
    let projected = account(original, account_id);
    if !projected["platformName"]
        .as_str()
        .is_some_and(|name| name == platform.name() || name.eq_ignore_ascii_case(platform.key()))
        || !projected["aliases"]
            .as_array()
            .is_some_and(|names| names.iter().any(|name| name == alias))
    {
        return Err("蚁小二平台账号与准备清单不一致".into());
    }
    let login_ok = projected["loginStatus"] == 1 || projected["loginStatus"] == "1";
    if !login_ok
        || projected["frozen"] == true
        || ["operable", "authenticated"]
            .iter()
            .any(|flag| projected[*flag] == false)
        || original
            .get("isOperate")
            .is_some_and(|value| !truthy(value))
    {
        return Err("蚁小二原账号未登录或不可发布".into());
    }
    Ok(original)
}

fn response(reply: Reply) -> Result<Value, String> {
    if !(200..300).contains(&reply.status)
        || reply.data.get("statusCode").is_some_and(|code| code != 0)
        || reply.data.get("code").is_some_and(|code| code != 0)
    {
        return Err("蚁小二未确认本次请求".into());
    }
    Ok(match reply.data {
        Value::Object(mut data) if data.contains_key("data") => {
            data.remove("data").unwrap_or_default()
        }
        value => value,
    })
}

fn upload_ticket(reply: Reply) -> Result<(Url, String), String> {
    let result = response(reply)?;
    let source = result["serviceUrl"]
        .as_str()
        .or_else(|| result["uploadUrl"].as_str())
        .ok_or("蚁小二未返回图片上传地址")?;
    let key = result["key"]
        .as_str()
        .or_else(|| result["fileKey"].as_str())
        .filter(|key| {
            !key.trim().is_empty() && key.len() <= 1000 && !key.chars().any(char::is_control)
        })
        .ok_or("蚁小二未返回有效图片编号")?;
    let url = Url::parse(source).map_err(|_| "蚁小二图片上传地址无效")?;
    if !valid_yixiaoer_upload(&url) {
        return Err("蚁小二图片上传地址不在允许范围内".into());
    }
    Ok((url, key.to_owned()))
}

fn remote_task_id(reply: Reply) -> Option<String> {
    let result = response(reply).ok()?;
    if let Some(task_id) = result.as_str().filter(|value| id(value)) {
        return Some(task_id.into());
    }
    ["taskSetId", "taskId", "id"].into_iter().find_map(|key| {
        result[key]
            .as_str()
            .filter(|value| id(value))
            .map(str::to_owned)
    })
}

pub(in crate::backend::publishing) fn selected_tags<'a>(
    platform: Platform,
    title: &str,
    tags: &[&'a str],
) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::new();
    let mut tags = tags
        .iter()
        .flat_map(|tag| tag.split(['#', '\n', ',']))
        .map(str::trim)
        .filter(|tag| !tag.is_empty() && seen.insert(tag.to_lowercase()))
        .collect::<Vec<_>>();
    let priority = |tag: &str| {
        u8::from(title.contains(tag)) * 10
            + u8::from(tag.encode_utf16().count() <= 4) * 3
            + u8::from(
                [
                    "一下",
                    "二下",
                    "三下",
                    "四下",
                    "五下",
                    "六下",
                    "语文",
                    "数学",
                    "英语",
                    "公开课",
                    "课件",
                    "教案",
                    "教学",
                    "课堂",
                ]
                .iter()
                .any(|word| tag.contains(word)),
            ) * 5
    };
    tags.sort_by_key(|tag| std::cmp::Reverse(priority(tag)));
    let max = if platform == Platform::Douyin { 5 } else { 10 };
    tags.truncate(max);
    tags
}

fn build_payload(
    platform: Platform,
    account_id: &str,
    client: Option<&str>,
    title: &str,
    description: &str,
    tags: &[&str],
    media: &[Media],
    music: Option<&music::Track>,
) -> Result<Value, String> {
    let cover = media.first().ok_or("缺少已上传的发布图片")?;
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut description = description
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| format!("<p>{}</p>", escape(line)))
        .collect::<String>();
    if !tags.is_empty() {
        description.push_str("<p>");
        for tag in tags {
            let text = escape(tag);
            let attribute = text.replace('"', "&quot;").replace('\'', "&#39;");
            description.push_str(&format!("<topic text=\"{attribute}\">#{text}</topic>"));
        }
        description.push_str("</p>");
    }
    if description.is_empty() {
        description.push_str("<p></p>");
    }
    let name = platform.name();
    let mut form = json!({"formType":"task","declaration":0,"title":title,"description":description,
        "images":media,"visibleType":0});
    if let Some(music) = music {
        form["music"] = serde_json::to_value(music).map_err(|_| "抖音配乐无法写入发布预览")?;
    }
    Ok(json!({
        "platforms":[name],"publishType":"imageText","publishChannel":if client.is_some() {"local"} else {"cloud"},
        "clientId":client,"coverKey":cover.key,
        "publishArgs":{
            "accountForms":[{"platformAccountId":account_id,"coverKey":cover.key,"cover":cover,"images":media,
                "mediaId":"","contentPublishForm":form}],
            "platformForms":{(name):{"formType":"task"}},"content":description
        }
    }))
}

#[cfg(test)]
#[test]
fn picture_submission_keeps_account_cover_topics_and_exact_provider_receipt() {
    let media = [
        Media {
            key: "cover".into(),
            format: "png",
            size: 16,
            width: 1080,
            height: 1440,
        },
        Media {
            key: "body-image".into(),
            format: "jpeg",
            size: 24,
            width: 1080,
            height: 1440,
        },
    ];
    let payload = build_payload(
        Platform::Xiaohongshu,
        "exact-account",
        Some("local-machine"),
        "课堂课件",
        "第一段<&\n第二段",
        &selected_tags(
            Platform::Xiaohongshu,
            "课堂课件",
            &["课件", "#课堂", "#课件", "\"引号\""],
        ),
        &media,
        None,
    )
    .unwrap();
    assert_eq!(payload["clientId"], "local-machine");
    assert_eq!(payload["publishChannel"], "local");
    let account = &payload["publishArgs"]["accountForms"][0];
    assert_eq!(account["platformAccountId"], "exact-account");
    assert_eq!(account["coverKey"], "cover");
    assert_eq!(account["images"][1]["key"], "body-image");
    assert_eq!(account["contentPublishForm"]["description"],
        "<p>第一段&lt;&amp;</p><p>第二段</p><p><topic text=\"课件\">#课件</topic><topic text=\"课堂\">#课堂</topic><topic text=\"&quot;引号&quot;\">#\"引号\"</topic></p>");
    assert_eq!(
        remote_task_id(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":{"taskSetId":"accepted-1"}})
        }),
        Some("accepted-1".into())
    );
    assert_eq!(
        remote_task_id(Reply {
            status: 500,
            data: json!({"data":"not-accepted"})
        }),
        None
    );
    assert!(upload_ticket(Reply {
        status: 200,
        data: json!({"data":{"serviceUrl":"https://oss.example.com/upload","key":"key"}})
    })
    .is_err());
    assert!(upload_ticket(Reply{status:200,data:json!({"data":{"uploadUrl":"https://oss-cn.aliyuncs.com/upload?signature=fixture","fileKey":"key"}})}).is_ok());
    let mut profile = json!({"id":"exact-account","platformName":"小红书","status":1,
        "platformAccountName":"原发布账号","platformAuthorId":"author-1"});
    assert!(validate_account(
        std::slice::from_ref(&profile),
        Platform::Xiaohongshu,
        "exact-account",
        "原发布账号"
    )
    .is_ok());
    assert!(validate_account(
        std::slice::from_ref(&profile),
        Platform::Douyin,
        "exact-account",
        "原发布账号"
    )
    .is_err());
    profile["platformName"] = json!("抖音");
    assert!(validate_account(
        std::slice::from_ref(&profile),
        Platform::Douyin,
        "exact-account",
        "原发布账号"
    )
    .is_ok());
    profile["isFreeze"] = Value::Bool(true);
    assert!(validate_account(&[profile], Platform::Douyin, "exact-account", "原发布账号").is_err());
}
