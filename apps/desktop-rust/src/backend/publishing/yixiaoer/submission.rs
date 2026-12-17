use super::{
    account, address, connection, get_yixiaoer, id, read_account_rows, read_settings_root, truthy,
    Backend, Connection, Reply,
};
use crate::backend::publishing::feishu::{
    submit_yixiaoer, upload_yixiaoer_asset, upload_yixiaoer_file, valid_yixiaoer_upload, Platform,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use url::Url;
use uuid::Uuid;

mod music;
pub(in crate::backend::publishing) use super::products::{approved_card, ApprovedCard};
pub(in crate::backend::publishing) use music::Choice as MusicChoice;

pub(in crate::backend::publishing) struct Sender {
    profile: Connection,
    client: Option<String>,
    account_id: String,
    author_id: String,
    platform: Platform,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::backend::publishing) enum SubmissionReceipt {
    Accepted(String),
    Rejected {
        http_status: u16,
        code: &'static str,
        reason: String,
    },
    Unknown(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::backend::publishing) enum AccountPreflightFailure {
    Frozen,
    LoginExpired,
}

impl AccountPreflightFailure {
    pub(in crate::backend::publishing) fn code(self) -> &'static str {
        match self {
            Self::Frozen => "ACCOUNT_FROZEN",
            Self::LoginExpired => "ACCOUNT_LOGIN_EXPIRED",
        }
    }

    pub(in crate::backend::publishing) fn reason(self) -> &'static str {
        match self {
            Self::Frozen => "蚁小二账号已冻结，请解除冻结后重新安排发布",
            Self::LoginExpired => "蚁小二账号登录失效，请重新登录后重新安排发布",
        }
    }
}

#[derive(Serialize)]
pub(in crate::backend::publishing) struct Media {
    key: String,
    size: usize,
    width: u32,
    height: u32,
    format: &'static str,
}

#[derive(Serialize)]
pub(in crate::backend::publishing) struct UploadedVideo {
    key: String,
    size: u64,
    width: u32,
    height: u32,
    duration: u64,
    format: &'static str,
}

impl Sender {
    pub(in crate::backend::publishing) fn authorize(
        backend: &Backend,
        platform: Platform,
        account_id: &str,
        alias: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(Self, Option<AccountPreflightFailure>), String> {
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
        let (author_id, failure) = sender.read_author(backend, alias, guard)?;
        sender.author_id = author_id;
        Ok((sender, failure))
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
    ) -> Result<Option<AccountPreflightFailure>, String> {
        let (author, failure) = self.read_author(backend, alias, guard)?;
        if author != self.author_id {
            return Err("原平台账号身份已变化，请重新核对".into());
        }
        Ok(failure)
    }

    pub(in crate::backend::publishing) fn resolve_product_card(
        &self,
        backend: &Backend,
        account: &str,
        approved: &ApprovedCard,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        if self.platform != Platform::Xiaohongshu {
            return Err("商品卡仅适用于小红书".into());
        }
        let get = |url: &Url, key: &str| {
            guard()?;
            self.current(backend)?;
            get_yixiaoer(url, key)
        };
        let product =
            super::products::resolve_for_submission(&self.profile, account, approved, get)?;
        guard()?;
        self.current(backend)?;
        Ok(product)
    }

    pub(in crate::backend::publishing) fn attach_product_card(
        &self,
        payload: &mut Value,
        product: Value,
    ) -> Result<(), String> {
        let form = &mut payload["publishArgs"]["accountForms"][0];
        if self.platform != Platform::Xiaohongshu || form["platformAccountId"] != self.account_id {
            return Err("商品卡发布目标与原小红书账号不一致".into());
        }
        form["contentPublishForm"]["shopping_cart"] = json!([product]);
        Ok(())
    }

    fn read_author(
        &self,
        backend: &Backend,
        alias: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(String, Option<AccountPreflightFailure>), String> {
        let request = |url: &Url, key: &str| {
            guard()?;
            self.current(backend)?;
            get_yixiaoer(url, key)
        };
        let rows = read_account_rows(&self.profile, request)?;
        let (account, failure) = validate_account(&rows, self.platform, &self.account_id, alias)?;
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
                            .append_pair("platform", self.platform.name());
                        if failure.is_none() {
                            url.query_pairs_mut().append_pair("loginStatus", "1");
                        }
                    }
                    request(&url, key)
                },
            )?;
            let (account, legacy_failure) =
                validate_account(&legacy, self.platform, &self.account_id, alias)?;
            if legacy_failure != failure {
                return Err("蚁小二原账号的两次查询状态不一致，请重新核对".into());
            }
            super::json_id(&account["platformAuthorId"]).ok_or("蚁小二缺少原平台账号身份")?
        };
        guard()?;
        self.current(backend)?;
        Ok((author, failure))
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

    pub(in crate::backend::publishing) fn upload_video(
        &self,
        backend: &Backend,
        mime: &str,
        size: u64,
        duration_ms: u64,
        width: u32,
        height: u32,
        file: &mut std::fs::File,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<UploadedVideo, String> {
        let format = match mime {
            "video/mp4" => "mp4",
            "video/quicktime" => "mov",
            _ => return Err("蚁小二视频仅支持 MP4 和 MOV".into()),
        };
        if size == 0 || width == 0 || height == 0 || duration_ms == 0 {
            return Err("发布视频元数据无效".into());
        }
        let mut url = address("/api/storages/cloud-publish/upload-url")?;
        url.query_pairs_mut()
            .append_pair("fileName", &format!("{}.{format}", Uuid::new_v4()))
            .append_pair("fileSize", &size.to_string())
            .append_pair("contentType", mime);
        guard()?;
        self.current(backend)?;
        let (remote, key) = upload_ticket(get_yixiaoer(&url, &self.profile.key)?)?;
        guard()?;
        self.current(backend)?;
        upload_yixiaoer_file(&backend.engine.app_data, &remote, file, size, mime)?;
        Ok(UploadedVideo {
            key,
            size,
            width,
            height,
            duration: duration_ms,
            format,
        })
    }

    pub(in crate::backend::publishing) fn post_once(&self, payload: &Value) -> SubmissionReceipt {
        super::receipts::invalidate_task_cache();
        let reply = address("/api/taskSets/v2")
            .and_then(|url| submit_yixiaoer(&url, &self.profile.key, payload));
        super::receipts::invalidate_task_cache();
        submission_receipt(reply)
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

    pub(in crate::backend::publishing) fn video_payload(
        &self,
        title: &str,
        description: &str,
        tags: &[&str],
        video: &UploadedVideo,
        cover: Option<&Media>,
        music: Option<&music::Track>,
    ) -> Result<Value, String> {
        build_video_payload(
            self.platform,
            &self.account_id,
            self.client.as_deref(),
            title,
            description,
            tags,
            video,
            cover,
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
) -> Result<(&'a Value, Option<AccountPreflightFailure>), String> {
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
    if original["isFreeze"] == true || original["frozen"] == true {
        return Ok((original, Some(AccountPreflightFailure::Frozen)));
    }
    let status = &projected["loginStatus"];
    if status == 2 || status == "2" {
        return Ok((original, Some(AccountPreflightFailure::LoginExpired)));
    }
    if status != 1 && status != "1" {
        return Err("蚁小二未返回可识别的账号登录状态，待核验".into());
    }
    if projected["frozen"] == true
        || ["operable", "authenticated"]
            .iter()
            .any(|flag| projected[*flag] == false)
        || original
            .get("isOperate")
            .is_some_and(|value| !truthy(value))
    {
        return Err("蚁小二原账号未登录或不可发布".into());
    }
    Ok((original, None))
}

fn response_ok(reply: &Reply) -> bool {
    (200..300).contains(&reply.status)
        && ["statusCode", "code"]
            .iter()
            .all(|key| reply.data.get(*key).is_none_or(|code| code == 0))
}

fn response(reply: Reply) -> Result<Value, String> {
    if !response_ok(&reply) {
        return Err(unconfirmed_api_diagnostics("蚁小二未确认本次请求", &reply));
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

fn remote_task_id(reply: &Reply) -> Option<String> {
    if !response_ok(reply) {
        return None;
    }
    let result = reply.data.get("data").unwrap_or(&reply.data);
    if let Some(task_id) = result
        .as_str()
        .filter(|value| id(value) && Uuid::parse_str(value).is_ok())
    {
        return Some(task_id.to_owned());
    }
    ["taskSetId", "taskId", "id"].into_iter().find_map(|key| {
        super::json_id(&result[key]).or_else(|| super::json_id(&result["data"][key]))
    })
}

fn submission_receipt(reply: Result<Reply, String>) -> SubmissionReceipt {
    let reply = match reply {
        Ok(reply) => reply,
        Err(error) => return SubmissionReceipt::Unknown(transport_reason(&error)),
    };
    if reply.status == 403 && reply.data["statusCode"] == 403 {
        if let Some(
            reason @ ("检测客户端设备未连接,请稍后再试" | "检测客户端设备未连接，请稍后再试"),
        ) = reply.data["message"].as_str()
        {
            return SubmissionReceipt::Rejected {
                http_status: 403,
                code: "CLIENT_OFFLINE",
                reason: reason.into(),
            };
        }
    }
    remote_task_id(&reply).map_or_else(
        || SubmissionReceipt::Unknown(unconfirmed_reply_reason(&reply)),
        SubmissionReceipt::Accepted,
    )
}

fn transport_reason(error: &str) -> String {
    match error {
        "蚁小二连接地址无效"
        | "蚁小二请求参数无效"
        | "无法准备蚁小二查询"
        | "无法准备蚁小二请求"
        | "系统 HTTPS 客户端路径无效"
        | "Windows 系统目录无法读取"
        | "系统 HTTPS 客户端无法启动"
        | "无法准备连接请求"
        | "连接响应无法读取"
        | "响应超出单页读取范围"
        | "HTTPS 连接进程未完成"
        | "无法解析域名，请检查网络或 DNS"
        | "无法连接目标服务器，请检查网络"
        | "HTTPS 请求超时，请检查网络或稍后重试"
        | "HTTPS 安全握手失败，请检查网络或代理设置"
        | "目标服务器未返回响应，请稍后重试"
        | "网络连接中途断开，请稍后重试"
        | "无法建立 HTTPS 连接，请检查网络"
        | "HTTPS 连接未返回状态"
        | "HTTPS 连接状态无效"
        | "服务返回了无法读取的响应" => error.to_owned(),
        _ => "蚁小二提交连接未返回可核对的响应".into(),
    }
}

fn unconfirmed_api_diagnostics(prefix: &str, reply: &Reply) -> String {
    let status = reply.status;
    let mut codes = ["statusCode", "code"]
        .iter()
        .filter_map(|key| {
            let value = reply.data.get(*key)?;
            let code = value
                .as_i64()
                .and_then(|code| i32::try_from(code).ok())
                .or_else(|| value.as_str()?.parse::<i32>().ok())?;
            (code != 0).then(|| code.to_string())
        })
        .collect::<Vec<_>>();
    codes.dedup();
    if !response_ok(reply) {
        let safe_msg = ["message", "msg", "errorMsg"]
            .iter()
            .find_map(|key| reply.data.get(*key).and_then(Value::as_str))
            .map(|raw| {
                raw.split_whitespace()
                    .filter(|token| {
                        !token.contains("://")
                            && !token.to_ascii_lowercase().contains("bearer")
                            && !token.to_ascii_lowercase().contains("token=")
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(120)
                    .collect::<String>()
            })
            .unwrap_or_default();
        if safe_msg.is_empty() {
            eprintln!("[publishing.yixiaoer] unconfirmed reply status={status} codes={codes:?}");
        } else {
            eprintln!(
                "[publishing.yixiaoer] unconfirmed reply status={status} codes={codes:?} msg={safe_msg}"
            );
        }
    }
    if !codes.is_empty() {
        return format!("{prefix}（HTTP {status}，业务错误码 {}）", codes.join("、"));
    }
    if response_ok(reply) {
        return format!("蚁小二响应缺少可核对的任务编号（HTTP {status}）");
    }
    format!("{prefix}（HTTP {status}）")
}

fn unconfirmed_reply_reason(reply: &Reply) -> String {
    unconfirmed_api_diagnostics("蚁小二提交结果待核对", reply)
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

fn format_description(description: &str, tags: &[&str]) -> String {
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut formatted = description
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| format!("<p>{}</p>", escape(line)))
        .collect::<String>();
    if !tags.is_empty() {
        formatted.push_str("<p>");
        for tag in tags {
            let text = escape(tag);
            let attribute = text.replace('"', "&quot;").replace('\'', "&#39;");
            formatted.push_str(&format!("<topic text=\"{attribute}\">#{text}</topic>"));
        }
        formatted.push_str("</p>");
    }
    if formatted.is_empty() {
        formatted.push_str("<p></p>");
    }
    formatted
}

fn default_ai_declaration(platform: Platform) -> u8 {
    match platform {
        Platform::Xiaohongshu => 2,
        Platform::Douyin => 3,
    }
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
    let description = format_description(description, tags);
    let name = platform.name();
    let mut form = json!({"formType":"task","declaration":default_ai_declaration(platform),"title":title,"description":description,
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

fn build_video_payload(
    platform: Platform,
    account_id: &str,
    client: Option<&str>,
    title: &str,
    description: &str,
    tags: &[&str],
    video: &UploadedVideo,
    cover: Option<&Media>,
    music: Option<&music::Track>,
) -> Result<Value, String> {
    let description = format_description(description, tags);
    let name = platform.name();
    let mut form = json!({
        "formType": "task",
        "declaration": default_ai_declaration(platform),
        "title": title,
        "description": description,
        "visibleType": 0
    });
    if let Some(music) = music {
        form["music"] = serde_json::to_value(music).map_err(|_| "抖音配乐无法写入发布预览")?;
    }
    let mut account_form = json!({
        "platformAccountId": account_id,
        "video": video,
        "mediaId": "",
        "contentPublishForm": form
    });
    let cover_key = if let Some(cover) = cover {
        account_form["coverKey"] = json!(cover.key);
        account_form["cover"] =
            serde_json::to_value(cover).map_err(|_| "视频封面无法写入发布任务")?;
        cover.key.as_str()
    } else {
        ""
    };
    Ok(json!({
        "platforms": [name],
        "publishType": "video",
        "publishChannel": if client.is_some() { "local" } else { "cloud" },
        "clientId": client,
        "coverKey": cover_key,
        "publishArgs": {
            "accountForms": [account_form],
            "platformForms": { (name): { "formType": "task" } },
            "content": description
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
    let mut payload = build_payload(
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
    assert_eq!(account["contentPublishForm"]["declaration"], 2);
    assert!(account["contentPublishForm"].get("shopping_cart").is_none());
    let sender = Sender {
        profile: Connection {
            team: "fixture-team".into(),
            key: "fixture-key".into(),
            generation: 1,
        },
        client: None,
        account_id: "exact-account".into(),
        author_id: "author-1".into(),
        platform: Platform::Xiaohongshu,
    };
    let item = json!({"yixiaoerId":"sku-2","yixiaoerName":"样例商品","providerOnly":"preserved"});
    sender
        .attach_product_card(&mut payload, item.clone())
        .unwrap();
    assert_eq!(
        payload["publishArgs"]["accountForms"][0]["contentPublishForm"]["shopping_cart"],
        json!([item])
    );
    let video = UploadedVideo {
        key: "cloud-publish/demo.mp4".into(),
        size: 48_000_000,
        width: 1080,
        height: 1440,
        duration: 21_500,
        format: "mp4",
    };
    let mut video_with_cover = build_video_payload(
        Platform::Xiaohongshu,
        "exact-account",
        Some("local-machine"),
        "视频标题",
        "第一行\n第二行",
        &["课件", "复习"],
        &video,
        Some(&media[0]),
        None,
    )
    .unwrap();
    sender
        .attach_product_card(&mut video_with_cover, item.clone())
        .unwrap();
    assert_eq!(
        video_with_cover["publishArgs"]["accountForms"][0]["contentPublishForm"]["shopping_cart"],
        json!([item])
    );
    assert_eq!(video_with_cover["publishType"], "video");
    assert_eq!(video_with_cover["publishChannel"], "local");
    assert_eq!(video_with_cover["coverKey"], "cover");
    let v_account = &video_with_cover["publishArgs"]["accountForms"][0];
    assert_eq!(v_account["video"]["key"], "cloud-publish/demo.mp4");
    assert_eq!(v_account["video"]["duration"], 21_500);
    assert_eq!(v_account["video"]["format"], "mp4");
    assert_eq!(v_account["coverKey"], "cover");
    assert_eq!(v_account["cover"]["key"], "cover");
    assert!(v_account.get("images").is_none());
    assert!(v_account["contentPublishForm"].get("images").is_none());
    assert_eq!(v_account["contentPublishForm"]["visibleType"], 0);
    assert_eq!(v_account["contentPublishForm"]["declaration"], 2);
    let douyin_picture = build_payload(
        Platform::Douyin,
        "exact-account",
        None,
        "抖音图文",
        "正文",
        &[],
        &media,
        None,
    )
    .unwrap();
    assert_eq!(
        douyin_picture["publishArgs"]["accountForms"][0]["contentPublishForm"]["declaration"],
        3
    );
    let douyin_video = build_video_payload(
        Platform::Douyin,
        "exact-account",
        None,
        "抖音视频",
        "正文",
        &[],
        &video,
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        douyin_video["publishArgs"]["accountForms"][0]["contentPublishForm"]["declaration"],
        3
    );
    let video_no_cover = build_video_payload(
        Platform::Xiaohongshu,
        "exact-account",
        None,
        "视频标题",
        "正文",
        &[],
        &video,
        None,
        None,
    )
    .unwrap();
    assert_eq!(video_no_cover["publishType"], "video");
    assert_eq!(video_no_cover["publishChannel"], "cloud");
    assert_eq!(video_no_cover["coverKey"], "");
    assert!(video_no_cover["publishArgs"]["accountForms"][0]
        .get("cover")
        .is_none());
    assert_eq!(
        remote_task_id(&Reply {
            status: 200,
            data: json!({"statusCode":0,"data":{"taskSetId":"accepted-1"}})
        }),
        Some("accepted-1".into())
    );
    assert_eq!(
        remote_task_id(&Reply {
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
    assert_eq!(
        validate_account(&[profile], Platform::Douyin, "exact-account", "原发布账号")
            .unwrap()
            .1,
        Some(AccountPreflightFailure::Frozen)
    );
}

#[cfg(test)]
#[test]
fn xiaohongshu_account_preflight_requires_explicit_provider_status_and_original_identity() {
    let mut row = json!({"id":"exact-account","platformName":"小红书","status":"2",
        "platformAccountName":"原发布账号","platformAuthorId":"author-1"});
    let check = |row: &Value, alias| {
        validate_account(
            std::slice::from_ref(row),
            Platform::Xiaohongshu,
            "exact-account",
            alias,
        )
        .map(|(_, failure)| failure)
    };
    assert_eq!(
        check(&row, "原发布账号"),
        Ok(Some(AccountPreflightFailure::LoginExpired))
    );
    assert!(check(&row, "另一个账号").is_err());
    row["status"] = json!(3);
    assert!(check(&row, "原发布账号").is_err());
    row["frozen"] = Value::Bool(true);
    assert_eq!(
        check(&row, "原发布账号"),
        Ok(Some(AccountPreflightFailure::Frozen))
    );
    row["frozen"] = json!("true");
    assert!(check(&row, "原发布账号").is_err());
    row["frozen"] = Value::Bool(false);
    row["status"] = json!(1);
    row["authenticated"] = Value::Bool(false);
    assert!(check(&row, "原发布账号").is_err());
}

#[cfg(test)]
#[test]
fn only_a_matching_structured_business_rejection_confirms_offline() {
    let reason = "检测客户端设备未连接，请稍后再试";
    let receipt = |status, data| submission_receipt(Ok(Reply { status, data }));
    assert_eq!(
        receipt(403, json!({"statusCode":403,"message":reason})),
        SubmissionReceipt::Rejected {
            http_status: 403,
            code: "CLIENT_OFFLINE",
            reason: reason.into()
        },
    );
    assert_eq!(
        receipt(200, json!({"statusCode":0,"data":{"taskSetId":203}})),
        SubmissionReceipt::Accepted("203".into()),
    );
    for (status, data) in [
        (403, json!({"statusCode":403,"message":"其他权限异常"})),
        (403, json!({"message":reason})),
        (500, json!({"statusCode":403,"message":reason})),
        (200, json!({"statusCode":403,"message":reason})),
        (200, json!({"statusCode":0,"data":"success"})),
    ] {
        assert!(matches!(
            receipt(status, data),
            SubmissionReceipt::Unknown(_)
        ));
    }
}

#[cfg(test)]
#[test]
fn unknown_submission_exposes_only_safe_diagnostics() {
    let reason = |status, data| match submission_receipt(Ok(Reply { status, data })) {
        SubmissionReceipt::Unknown(reason) => reason,
        other => panic!("expected unknown result, got {other:?}"),
    };
    assert_eq!(
        reason(
            502,
            json!({"statusCode":502,"code":"30201","message":"响应不透明标记"})
        ),
        "蚁小二提交结果待核对（HTTP 502，业务错误码 502、30201）",
    );
    assert_eq!(
        reason(
            200,
            json!({"statusCode":0,"data":{},"message":"响应不透明标记"})
        ),
        "蚁小二响应缺少可核对的任务编号（HTTP 200）",
    );
    assert_eq!(
        reason(403, json!({"code":"响应不透明标记"})),
        "蚁小二提交结果待核对（HTTP 403）"
    );
    assert_eq!(
        submission_receipt(Err("无法建立 HTTPS 连接，请检查网络".into())),
        SubmissionReceipt::Unknown("无法建立 HTTPS 连接，请检查网络".into()),
    );
    assert_eq!(
        submission_receipt(Err("传输不透明标记".into())),
        SubmissionReceipt::Unknown("蚁小二提交连接未返回可核对的响应".into()),
    );
    assert_eq!(
        response(Reply {
            status: 403,
            data: json!({"statusCode": 403, "message": "token=secret-value 无权限"}),
        })
        .unwrap_err(),
        "蚁小二未确认本次请求（HTTP 403，业务错误码 403）",
    );
    assert_eq!(
        response(Reply {
            status: 500,
            data: Value::Null,
        })
        .unwrap_err(),
        "蚁小二未确认本次请求（HTTP 500）",
    );
}
