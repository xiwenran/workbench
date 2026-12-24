use super::{child, optional_json, publishing_root};
use crate::{
    backend::{error, json_response, Backend, Body},
    conversations::is_thread_id,
    file_identity::identify,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use hyper::{Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, Read},
    path::Path,
    sync::Arc,
    time::Duration,
};
use url::Url;

mod connection;
mod import_write;
#[cfg(feature = "desktop")]
pub(super) use import_write::Writer as ImportWriter;
mod media;
mod transport;
#[cfg(feature = "desktop")]
pub(in crate::backend) use transport::system_command;
#[cfg(not(feature = "desktop"))]
pub(in crate::backend) use transport::verify_system_curl;
pub(crate) use connection::SettingsAction;
pub(in crate::backend) use connection::{apply_settings, ConnectionState};
pub(super) use connection::integration_state;
#[cfg(feature = "desktop")]
pub(in crate::backend) use connection::{persist_account_slot, private_new_file, read_settings_root};
#[cfg(not(feature = "desktop"))]
pub(in crate::backend) use connection::{private_new_file, read_settings_root};
pub(super) use media::MediaBatch;
pub(super) use transport::{
    get_yixiaoer, submit_yixiaoer, upload_yixiaoer_asset, upload_yixiaoer_file,
    valid_yixiaoer_upload,
};

const FEISHU: &str = "https://open.feishu.cn";
const ACCOUNT_RECORD_LIMIT: u64 = 65_536;

pub(super) fn cli_configured(backend: &Backend) -> bool {
    [Platform::Xiaohongshu, Platform::Douyin].into_iter()
        .any(|platform| connection::resolve(backend, platform).is_ok())
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    let input = match RecordQuery::parse(uri.query()) {
        Ok(input) => input,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let result = tokio::task::spawn_blocking(move || {
        let root_error = || {
            (
                StatusCode::CONFLICT,
                "发布工作区已变化，请刷新后查询".into(),
            )
        };
        let project = ProjectAnchor::open(&backend, &input.project)?;
        let (profile, generation) = connection::resolve(&backend, input.platform)
            .map_err(|message| (StatusCode::SERVICE_UNAVAILABLE, message))?;
        if !project.current(&backend, &input.project) {
            return Err(root_error());
        }
        let results = fetch_records(&profile, &input, transport::post)
            .map_err(|message| (StatusCode::BAD_GATEWAY, message))?;
        if !project.current(&backend, &input.project) {
            return Err(root_error());
        }
        if !connection::unchanged(&backend, generation) {
            return Err((
                StatusCode::CONFLICT,
                "飞书连接已更新，请重新读取记录".into(),
            ));
        }
        Ok(results)
    })
    .await;
    match result {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::BAD_GATEWAY, "飞书记录查询未完成"),
    }
}

pub(super) struct ProjectAnchor {
    path: std::path::PathBuf,
    directory: std::fs::File,
}

impl ProjectAnchor {
    #[cfg(test)]
    pub(super) fn fixture(path: &Path) -> Self {
        let directory = Dir::open_ambient_dir(path, ambient_authority()).unwrap().into_std_file();
        Self { path: path.into(), directory }
    }
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn open(backend: &Backend, project: &str) -> Result<Self, (StatusCode, String)> {
        let path = publishing_root(backend, project)?;
        let directory = Dir::open_ambient_dir(&path, ambient_authority())
            .map_err(|_| (StatusCode::CONFLICT, "发布工作区目录不可读取".into()))?
            .into_std_file();
        Ok(Self { path, directory })
    }

    pub(super) fn current(&self, backend: &Backend, project: &str) -> bool {
        publishing_root(backend, project).is_ok_and(|path| path == self.path)
            && identify(&self.directory).is_ok_and(|identity| {
                crate::file_identity::export_directory_is_current(&self.path, &identity)
            })
    }

    pub(super) fn open_directory(&self) -> Result<Dir, String> {
        self.directory
            .try_clone()
            .map(Dir::from_std_file)
            .map_err(|_| "发布工作区目录不可读取".into())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Platform {
    Xiaohongshu,
    Douyin,
}

impl Platform {
    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Xiaohongshu => "xiaohongshu",
            Self::Douyin => "douyin",
        }
    }
    fn status_field(self) -> &'static str {
        match self {
            Self::Xiaohongshu => "小红书发布状态",
            Self::Douyin => "抖音发布状态",
        }
    }
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Xiaohongshu => "小红书",
            Self::Douyin => "抖音",
        }
    }
    fn app_slot(self) -> &'static str {
        match self {
            Self::Xiaohongshu => "xiaohongshuAppToken",
            Self::Douyin => "douyinAppToken",
        }
    }
}

pub(super) struct ScanSource {
    pub(super) platform: Platform,
    pub(super) records: Vec<Value>,
    base: String,
    table: String,
}

#[derive(serde::Deserialize, serde::Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PublicationScope {
    base_token: String,
    table_id: String,
    record_id: String,
    pub(super) platform: String,
}

impl ScanSource {
    pub(super) fn publication_scope(&self, id: &str) -> PublicationScope {
        PublicationScope {
            base_token: self.base.clone(),
            table_id: self.table.clone(),
            record_id: id.into(),
            platform: self.platform.key().into(),
        }
    }

    #[cfg(test)]
    pub(super) fn fixture() -> Self {
        Self {
            platform: Platform::Xiaohongshu,
            records: Vec::new(),
            base: "fixture-base".into(),
            table: "fixture-table".into(),
        }
    }

    pub(super) fn scope_hash(&self, record: &str) -> Result<String, String> {
        self.publication_scope(record).digest()
    }

    pub(super) fn approved_card_filename(&self, record: &str) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        if self.platform != Platform::Xiaohongshu || !valid_id(record) {
            return Err("商品卡对应的飞书原记录无效".into());
        }
        let scope = serde_json::to_vec(&[self.base.as_str(), self.table.as_str(), record])
            .map_err(|_| "商品卡对应的飞书原记录无法核对")?;
        Ok(format!("approved-card-{:x}.json", Sha256::digest(scope)))
    }

    pub(super) fn matches_scope(&self, scope: &Value, record: &str) -> bool {
        scope["baseToken"] == self.base
            && scope["tableId"] == self.table
            && scope["recordId"] == record
            && scope["platform"] == self.platform.key()
    }
}

impl PublicationScope {
    pub(super) fn digest(&self) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        let bytes = serde_json::to_vec(self).map_err(|_| "发布事实归属无效")?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
}

pub(super) fn current_scope_hash(
    backend: &Backend,
    platform: Platform,
    record_id: &str,
) -> Result<(String, u64), String> {
    let (profile, generation) = connection::resolve(backend, platform)?;
    let scope = PublicationScope {
        base_token: profile.app_token,
        table_id: profile.table_id,
        record_id: record_id.to_owned(),
        platform: platform.key().into(),
    };
    Ok((scope.digest()?, generation))
}

pub(super) fn scan_pending(
    backend: &Backend,
    project: &str,
    platform: Platform,
    guard: impl Fn() -> Result<(), String>,
) -> Result<ScanSource, String> {
    let (profile, generation) = connection::resolve(backend, platform)?;
    let mut cursor = String::new();
    let mut token = None;
    let mut seen = std::collections::HashSet::new();
    let mut ids = std::collections::HashSet::new();
    let mut records = Vec::new();
    loop {
        guard()?;
        if !connection::unchanged(backend, generation) {
            return Err("飞书连接已变化，请重新扫描".into());
        }
        let page = fetch_page(
            &profile,
            &RecordQuery {
                project: project.into(),
                platform,
                cursor: cursor.clone(),
                limit: 80,
                status: "待发布".into(),
            },
            &transport::post,
            &mut token,
        )?;
        for record in page["records"].as_array().ok_or("飞书排期返回格式无效")? {
            let key = record["recordId"].as_str().ok_or("飞书记录缺少编号")?;
            if !ids.insert(key.to_owned()) {
                return Err("飞书排期分页出现重复记录，请重试".into());
            }
            records.push(record.clone());
        }
        let Some(next) = page["nextCursor"].as_str() else {
            break;
        };
        if !seen.insert(next.to_owned()) {
            return Err("飞书排期分页出现循环，请重试".into());
        }
        cursor = next.into();
    }
    guard()?;
    if !connection::unchanged(backend, generation) {
        return Err("飞书连接已变化，请重新扫描".into());
    }
    Ok(ScanSource {
        platform,
        records,
        base: profile.app_token,
        table: profile.table_id,
    })
}

struct RecordQuery {
    project: String,
    platform: Platform,
    cursor: String,
    limit: u8,
    status: String,
}

impl RecordQuery {
    fn parse(query: Option<&str>) -> Result<Self, &'static str> {
        let url = Url::parse(&format!("http://127.0.0.1/?{}", query.unwrap_or_default()))
            .map_err(|_| "飞书查询参数无效")?;
        let mut values = HashMap::new();
        for (key, value) in url.query_pairs() {
            if matches!(
                key.as_ref(),
                "projectId" | "platform" | "cursor" | "limit" | "status"
            ) && values
                .insert(key.into_owned(), value.into_owned())
                .is_some()
            {
                return Err("飞书查询参数重复");
            }
        }
        let project = values
            .remove("projectId")
            .filter(|id| is_thread_id(id))
            .ok_or("发布工作区编号无效")?;
        let platform = match values.get("platform").map(String::as_str) {
            Some("xiaohongshu") => Platform::Xiaohongshu,
            Some("douyin") => Platform::Douyin,
            _ => return Err("请选择小红书或抖音"),
        };
        let limit = values.get("limit").map_or(Ok(80), |value| {
            value
                .parse::<u8>()
                .ok()
                .filter(|limit| (1..=100).contains(limit))
                .ok_or("每页条数须为 1 至 100")
        })?;
        let cursor = values.remove("cursor").unwrap_or_default();
        let status = values.remove("status").unwrap_or_default();
        if !valid_text(&cursor, 2000) || !valid_text(&status, 20) {
            return Err("飞书分页标识或状态无效");
        }
        Ok(Self {
            project,
            platform,
            cursor,
            limit,
            status,
        })
    }
}

// Credential values stay with the native host. This type has no renderer or log representation.
struct Profile {
    app_id: String,
    app_secret: String,
    app_token: String,
    table_id: String,
}

// The caller supplies the configured product Base. Requests stay on the same Feishu origin.
pub(in crate::backend) fn product_records(
    connection: &[String; 5],
    product: &str,
    skus: &[String],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<ProductRecords, String> {
    let [app_id, app_secret, app_token, product_table, sku_table] = connection;
    if [app_id, app_token, product_table, sku_table].into_iter().any(|id| !valid_id(id))
        || !valid_id(product)
        || skus.is_empty()
        || skus.len() > 100
        || skus.iter().any(|id| !valid_id(id))
    {
        return Err("飞书商品表、规格表或记录编号无效".into());
    }
    let post = |url: &Url, access: Option<&str>, data: &Value| {
        guard()?;
        let result = transport::post(url, access, data);
        guard()?;
        result
    };
    let mut profile = Profile {
        app_id: app_id.clone(),
        app_secret: app_secret.clone(),
        app_token: app_token.clone(),
        table_id: product_table.clone(),
    };
    let mut access = None;
    let product_id = [product.to_owned()];
    let mut products = fetch_raw_selected(&profile, &product_id, &post, &mut access)?;
    let product = products.pop().ok_or("飞书未返回本次商品")?;
    profile.table_id.clone_from(sku_table);
    let records = fetch_raw_selected(&profile, skus, &post, &mut access)?;
    Ok(ProductRecords {
        product,
        skus: records,
        product_table: product_table.clone(),
        profile,
        access: access.ok_or("飞书商品附件连接暂不可用")?,
    })
}

pub(in crate::backend) struct ProductRecords {
    pub(in crate::backend) product: Value,
    pub(in crate::backend) skus: Vec<Value>,
    product_table: String,
    profile: Profile,
    access: String,
}

impl ProductRecords {
    pub(in crate::backend) fn promotion_fields(
        &mut self,guard:&impl Fn()->Result<(),String>,
    )->Result<Vec<Value>,String>{
        table_fields(&self.profile, &mut self.access, guard)
    }

    pub(in crate::backend) fn refresh_promotion_row(
        &mut self, record:&str,guard:&impl Fn()->Result<(),String>,
    )->Result<Value,String>{
        if !self.skus.iter().any(|row|row["record_id"]==record){
            return Err("飞书规格不在本次确认范围内".into());
        }
        let post=|url:&Url,access:Option<&str>,body:&Value|{
            guard()?;
            let result=transport::post(url,access,body);
            guard()?;
            result
        };
        let mut access=Some(self.access.clone());
        let mut rows=fetch_raw_selected(&self.profile,&[record.to_owned()],&post,&mut access)?;
        self.access=access.ok_or("飞书连接未确认")?;
        rows.pop().ok_or_else(||"飞书规格未回读".into())
    }

    pub(in crate::backend) fn update_promotion_row(
        &self,record:&str,fields:&Value,guard:&impl Fn()->Result<(),String>,
    )->Result<(),String>{
        if !self.skus.iter().any(|row|row["record_id"]==record){
            return Err("飞书规格不在本次确认范围内".into());
        }
        let url=Url::parse(&format!("{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/records/{record}",
            self.profile.app_token,self.profile.table_id)).map_err(|_|"飞书规格地址无效")?;
        guard()?;
        let result=transport::put_promotion(&url,&self.access,&json!({"fields":fields}));
        guard()?;
        let result=result?;
        ensure_success(&result,"飞书特价回写未获确认")?;
        if result.data["data"]["record"]["record_id"]!=record {
            return Err("飞书回写响应的规格编号不符".into());
        }
        Ok(())
    }

    pub(in crate::backend) fn delivery_records(
        &mut self,
        table: &str,
        ids: &[String],
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Vec<Value>, String> {
        if !valid_id(table) || table == self.product_table || table == self.profile.table_id
        {
            return Err("请填写本商品的飞书发货分享表编号".into());
        }
        if ids.is_empty() || ids.len() > self.skus.len() || ids.iter().any(|id| !valid_id(id)) {
            return Err("本次发货记录编号无效".into());
        }
        let post = |url: &Url, access: Option<&str>, data: &Value| {
            guard()?;
            let result = transport::post(url, access, data);
            guard()?;
            result
        };
        let profile = Profile {
            app_id: self.profile.app_id.clone(),
            app_secret: self.profile.app_secret.clone(),
            app_token: self.profile.app_token.clone(),
            table_id: table.into(),
        };
        let mut access = Some(self.access.clone());
        let result = fetch_raw_selected(&profile, ids, &post, &mut access)?;
        self.access = access.ok_or("飞书发货表连接暂不可用")?;
        Ok(result)
    }

    pub(in crate::backend) fn download_image(
        &mut self,
        record: &str,
        field: &str,
        index: usize,
        target: &mut std::fs::File,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(u64, String), String> {
        let (row, table) = match field {
            "主图" | "详情图" if self.product["record_id"] == record => (&self.product, &self.product_table),
            "规格图" => (self.skus.iter().find(|row| row["record_id"] == record).ok_or("规格图片不属于本次商品")?,
                &self.profile.table_id),
            _ => return Err("图片不属于本次飞书商品资料".into()),
        };
        let entries = row["fields"][field].as_array().ok_or("飞书记录缺少本次图片字段")?;
        let entry = entries.get(index).ok_or("飞书记录缺少本次指定图片")?;
        let attachment = media::attachment(entry, false, table, record)?;
        media::download_attachment(&self.profile, &mut self.access, &attachment, target, guard)
    }
}

fn table_fields(profile: &Profile, access: &mut String, guard: &impl Fn() -> Result<(), String>) -> Result<Vec<Value>, String> {
    let base = format!("{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/fields", profile.app_token, profile.table_id);
    let mut fields = Vec::new();
    let mut cursor = String::new();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..20 {
        let mut url = Url::parse(&base).map_err(|_| "飞书表字段地址无效")?;
        url.query_pairs_mut().append_pair("page_size", "100");
        if !cursor.is_empty() { url.query_pairs_mut().append_pair("page_token", &cursor); }
        guard()?;
        let mut response = transport::product_fields(&url, access)?;
        guard()?;
        if response.status == 401 {
            *access = tenant_token(profile, &transport::post)?;
            guard()?;
            response = transport::product_fields(&url, access)?;
            guard()?;
        }
        ensure_success(&response, "飞书表字段无法读取")?;
        let data = &response.data["data"];
        let items = data["items"].as_array().ok_or("飞书表字段结构无效")?;
        fields.extend(items.iter().cloned());
        let Some(next) = page_cursor(data,&cursor)? else { return Ok(fields); };
        if !seen.insert(next.clone()) { return Err("飞书表字段分页位置重复".into()); }
        cursor = next;
    }
    Err("飞书表字段未完整读回".into())
}

pub(super) fn import_schema(
    backend: &Backend, platform: Platform, guard: &impl Fn() -> Result<(), String>,
) -> Result<(std::collections::BTreeMap<String, u64>, String), String> {
    let (profile,generation) = connection::resolve(backend,platform)?;
    let check = || -> Result<(), String> {
        guard()?;
        if !connection::unchanged(backend, generation) {
            return Err("飞书连接已更新，请重新预览".into());
        }
        Ok(())
    };
    check()?;
    let mut access = tenant_token(&profile, &transport::post)?;
    let fields = table_fields(&profile,&mut access,&check)?;
    check()?;
    let names = fields.iter().map(|field| {
        let name = field["field_name"].as_str().filter(|name| !name.trim().is_empty())
            .ok_or("飞书表字段名称无效")?;
        let kind = field["type"].as_u64().ok_or("飞书表字段类型无法核对")?;
        Ok::<_,String>((name.to_owned(), kind))
    }).collect::<Result<std::collections::BTreeMap<_,_>,_>>()?;
    if names.len() != fields.len() {
        return Err("飞书表含有重名字段，请先核对表结构".into());
    }
    let destination = import_destination(&profile, generation);
    Ok((names,destination))
}

fn import_destination(profile: &Profile, generation: u64) -> String {
    use sha2::{Digest,Sha256};
    format!("{:x}",Sha256::digest(json!([profile.app_id,profile.app_token,profile.table_id,generation]).to_string()))
}

fn read_profile(
    app_data: &Path,
    platform: Platform,
    connection: &ConnectionState,
) -> Result<Profile, String> {
    let root = Dir::open_ambient_dir(app_data, ambient_authority())
        .map_err(|_| "工作台配置目录无法打开")?;
    let file = root
        .try_clone()
        .map_err(|_| "工作台配置目录无法核对")?
        .into_std_file();
    let id = identify(&file).map_err(|_| "工作台配置目录无法核对")?;
    if !crate::file_identity::export_directory_is_current(app_data, &id) {
        return Err("工作台配置目录已变化".into());
    }
    let state = child(&root, "state")?;
    let settings =
        optional_json(state.as_ref(), "settings.json")?.ok_or("当前工作台配置缺少飞书连接")?;
    let vault = connection::open_vault(&root);
    let feishu = &settings["integrations"]["zhifa"]["feishu"];
    let app_id = id_field(&feishu["appId"]).ok_or("飞书应用编号未配置或无效")?;
    let key = |slot| connection.read_slot(vault.as_ref().map(Option::as_ref), slot);
    let app_secret = key("feishuAppSecret")?.ok_or("当前工作台配置缺少飞书应用凭据")?;
    let selected = &feishu["tables"][platform.key()]["tableId"];
    let (app_token, table_id) = match id_field(selected) {
        Some(table) => {
            let token = match key(platform.app_slot())? {
                Some(token) => token,
                None => key("feishuAppToken")?.ok_or("当前平台缺少飞书多维表连接")?,
            };
            (token, table)
        }
        None => (
            key("feishuAppToken")?.ok_or("当前平台缺少飞书多维表连接")?,
            id_field(&feishu["tableId"]).ok_or("当前平台缺少飞书数据表编号")?,
        ),
    };
    if !valid_id(&app_token) {
        return Err("飞书多维表连接格式无效".into());
    }
    if !crate::file_identity::export_directory_is_current(app_data, &id) {
        return Err("工作台配置目录已变化".into());
    }
    Ok(Profile {
        app_id,
        app_secret,
        app_token,
        table_id,
    })
}

pub(in crate::backend::publishing) fn platform_configured(
    backend: &Backend,
    platform: Platform,
) -> Result<bool, String> {
    let state = backend
        .publishing_feishu
        .lock()
        .map_err(|_| "飞书连接暂不可读")?;
    platform_configured_in(&backend.engine.app_data, platform, &state)
}

fn platform_configured_in(
    app_data: &Path,
    platform: Platform,
    connection: &connection::ConnectionState,
) -> Result<bool, String> {
    let root = Dir::open_ambient_dir(app_data, ambient_authority())
        .map_err(|_| "工作台配置目录无法打开")?;
    let file = root
        .try_clone()
        .map_err(|_| "工作台配置目录无法核对")?
        .into_std_file();
    let id = identify(&file).map_err(|_| "工作台配置目录无法核对")?;
    if !crate::file_identity::export_directory_is_current(app_data, &id) {
        return Err("工作台配置目录已变化".into());
    }
    let state = child(&root, "state")?;
    let Some(settings) = optional_json(state.as_ref(), "settings.json")? else {
        return Ok(false);
    };
    let vault = connection::open_vault(&root);
    let feishu = &settings["integrations"]["zhifa"]["feishu"];
    let app_id = optional_valid_id(&feishu["appId"], "飞书应用编号格式无效")?;
    let key = |slot| connection.read_slot(vault.as_ref().map(Option::as_ref), slot);
    let app_secret = key("feishuAppSecret")?;
    if app_id.is_none() && app_secret.is_none() {
        return Ok(false);
    }
    if app_id.is_none() || app_secret.is_none() {
        return Err("当前工作台配置缺少飞书应用编号或凭据".into());
    }

    let other = match platform {
        Platform::Xiaohongshu => Platform::Douyin,
        Platform::Douyin => Platform::Xiaohongshu,
    };
    let selected_table = optional_valid_id(
        &feishu["tables"][platform.key()]["tableId"],
        "当前平台飞书数据表编号格式无效",
    )?;
    let read_token = |slot| -> Result<Option<String>, String> {
        match key(slot)? {
            Some(token) if valid_id(&token) => Ok(Some(token)),
            Some(_) => Err("飞书多维表连接格式无效".into()),
            None => Ok(None),
        }
    };
    let platform_token = read_token(platform.app_slot())?;

    let configured = if selected_table.is_some() {
        if platform_token.is_some() || read_token("feishuAppToken")?.is_some() {
            true
        } else {
            return Err("当前平台缺少飞书多维表连接".into());
        }
    } else if platform_token.is_some() {
        return Err("当前平台缺少飞书数据表编号".into());
    } else {
        let other_table_raw = &feishu["tables"][other.key()]["tableId"];
        let other_has_table = has_non_empty_field(other_table_raw);
        let default_table =
            optional_valid_id(&feishu["tableId"], "飞书默认数据表编号格式无效")?;
        let default_token = read_token("feishuAppToken")?;
        match default_table {
            None => {
                if !other_has_table && default_token.is_some() {
                    return Err("当前平台缺少飞书数据表编号".into());
                }
                false
            }
            Some(ref top_tbl) => {
                // 若顶层默认 tableId 已被另一平台的分表显式占用，则本平台留空代表未启用；
                // 若另一平台使用的是独立分表 ID（如云端小红书走顶层默认表、抖音走独立分表），本平台继续回退启用顶层默认表。
                let other_claims_top = other_table_raw
                    .as_str()
                    .is_some_and(|s| s.trim() == top_tbl.as_str());
                if other_claims_top {
                    false
                } else if default_token.is_some() {
                    true
                } else {
                    return Err("当前平台缺少飞书多维表连接".into());
                }
            }
        }
    };

    if !crate::file_identity::export_directory_is_current(app_data, &id) {
        return Err("工作台配置目录已变化".into());
    }
    Ok(configured)
}

fn has_non_empty_field(field: &Value) -> bool {
    match field {
        Value::Null => false,
        Value::String(raw) => !raw.trim().is_empty(),
        _ => true,
    }
}

fn optional_valid_id(field: &Value, invalid_message: &str) -> Result<Option<String>, String> {
    match field {
        Value::Null => Ok(None),
        Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else if valid_id(trimmed) {
                Ok(Some(trimmed.to_owned()))
            } else {
                Err(invalid_message.into())
            }
        }
        _ => Err(invalid_message.into()),
    }
}

pub(in crate::backend) fn account_slot(directory: &Dir, slot: &'static str) -> Result<Option<String>, String> {
    let name = format!("{slot}.json");
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let open = || {
        directory
            .open_with(&name, &options)
            .map(|file| file.into_std())
    };
    let mut file = match open() {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("保存的飞书连接无法读取".into()),
    };
    let before = private(&file, false)?;
    let observed = identify(&file).map_err(|_| "保存的飞书连接无法核对")?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(ACCOUNT_RECORD_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "保存的飞书连接无法读取")?;
    let after = open().map_err(|_| "保存的飞书连接已变化")?;
    let after_meta = private(&after, false)?;
    if identify(&after).ok().as_ref() != Some(&observed)
        || before.len() != bytes.len() as u64
        || before.len() != after_meta.len()
        || before.modified().ok() != after_meta.modified().ok()
    {
        return Err("保存的飞书连接已变化".into());
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "保存的飞书连接格式无效")?;
    if value["version"] != 3
        || value["slot"] != slot
        || value["revision"].as_str().is_none_or(str::is_empty)
        || value.get("key").is_none()
    {
        return Err("保存的飞书连接格式无效".into());
    }
    match (value["mode"].as_str(), &value["key"]) {
        (Some("remember" | "session"), Value::Null) => Ok(None),
        (Some("remember"), Value::String(value))
            if !value.trim().is_empty() && valid_text(value, 8192) =>
        {
            Ok(Some(value.clone()))
        }
        _ => Err("保存的飞书连接格式无效".into()),
    }
}

fn private(file: &std::fs::File, directory: bool) -> Result<std::fs::Metadata, String> {
    let metadata = file.metadata().map_err(|_| "飞书连接文件无法核对")?;
    if (directory && !metadata.is_dir())
        || (!directory
            && (!metadata.is_file()
                || metadata.len() > ACCOUNT_RECORD_LIMIT
                || identify(file)
                    .map(|identity| identity.links != 1)
                    .unwrap_or(true)))
    {
        return Err("飞书连接文件形式无效".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
            return Err("保存的飞书连接目录或文件权限不符".into());
        }
    }
    #[cfg(windows)]
    connection::verify_windows_private(file)?;
    Ok(metadata)
}

fn valid_text(text: &str, limit: usize) -> bool {
    text.encode_utf16().count() <= limit && !text.chars().any(char::is_control)
}

fn id_field(field: &Value) -> Option<String> {
    field
        .as_str()
        .filter(|value| valid_id(value))
        .map(str::to_owned)
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(super) struct Reply {
    pub(super) status: u16,
    pub(super) data: Value,
}

fn fetch_records(
    profile: &Profile,
    input: &RecordQuery,
    transport: impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
) -> Result<Value, String> {
    fetch_page(profile, input, &transport, &mut None)
}

pub(super) fn selected_records(
    backend: &Backend,
    platform: Platform,
    ids: &[String],
) -> Result<ScanSource, String> {
    selected_records_with_missing(backend, platform, ids, false)
}

pub(super) fn selected_records_allow_missing(
    backend: &Backend,
    platform: Platform,
    ids: &[String],
) -> Result<ScanSource, String> {
    selected_records_with_missing(backend, platform, ids, true)
}

fn selected_records_with_missing(
    backend: &Backend,
    platform: Platform,
    ids: &[String],
    allow_missing: bool,
) -> Result<ScanSource, String> {
    if ids.is_empty() || ids.len() > 100 || ids.iter().any(|id| !valid_id(id)) {
        return Err("请选择 1 至 100 条有效飞书记录".into());
    }
    let (profile, generation) = connection::resolve(backend, platform)?;
    let records = fetch_selected(&profile, platform, ids, allow_missing, &transport::post)?;
    if !connection::unchanged(backend, generation) {
        return Err("飞书连接已变化，请重新核对".into());
    }
    Ok(ScanSource {
        platform,
        records,
        base: profile.app_token,
        table: profile.table_id,
    })
}

fn fetch_selected(
    profile: &Profile,
    platform: Platform,
    ids: &[String],
    allow_missing: bool,
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
) -> Result<Vec<Value>, String> {
    fetch_raw_selected_with_missing(profile, ids, transport, &mut None, allow_missing)?
        .iter()
        .map(|row| record(row, platform))
        .collect()
}

fn fetch_raw_selected(
    profile: &Profile,
    ids: &[String],
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
    token: &mut Option<String>,
) -> Result<Vec<Value>, String> {
    fetch_raw_selected_with_missing(profile, ids, transport, token, false)
}

fn fetch_raw_selected_with_missing(
    profile: &Profile,
    ids: &[String],
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
    token: &mut Option<String>,
    allow_missing: bool,
) -> Result<Vec<Value>, String> {
    let url = Url::parse(&format!(
        "{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/records/batch_get",
        profile.app_token, profile.table_id
    ))
    .map_err(|_| "飞书批量回读地址无效")?;
    let response = authorized_post(
        profile,
        &url,
        &json!({"record_ids":ids,"automatic_fields":true}),
        transport,
        token,
    )?;
    ensure_success(&response, "飞书记录回读失败")?;
    let data = response.data["data"]["records"]
        .as_array()
        .ok_or("飞书回读缺少记录")?;
    let mut found = std::collections::HashSet::new();
    let mut result = Vec::new();
    for raw in data {
        let key = raw["record_id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("飞书回读缺少记录编号")?;
        if !ids.iter().any(|id| id == key) || !found.insert(key.to_owned()) {
            return Err("飞书回读返回了其他记录或重复编号".into());
        }
        result.push(raw.clone());
    }
    if !allow_missing && found.len() != ids.len() {
        return Err("飞书原记录已删除或移出当前数据表，已跳过核对".into());
    }
    Ok(result)
}

fn fetch_page(
    profile: &Profile,
    input: &RecordQuery,
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
    access: &mut Option<String>,
) -> Result<Value, String> {
    let data = fetch_page_data(profile, input, transport, access)?;
    let records = data["items"]
        .as_array()
        .ok_or("飞书返回的记录格式无效")?
        .iter()
        .map(|item| record(item, input.platform))
        .collect::<Result<Vec<_>, _>>()?;
    let cursor = page_cursor(&data, &input.cursor)?;
    Ok(json!({"records":records,"hasMore":cursor.is_some(),"nextCursor":cursor}))
}

fn fetch_page_data(
    profile: &Profile, input: &RecordQuery,
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
    access: &mut Option<String>,
) -> Result<Value, String> {
    let mut records_url = Url::parse(&format!(
        "{FEISHU}/open-apis/bitable/v1/apps/{}/tables/{}/records/search",
        profile.app_token, profile.table_id
    ))
    .map_err(|_| "飞书数据表连接无效")?;
    records_url
        .query_pairs_mut()
        .append_pair("page_size", &input.limit.to_string());
    if !input.cursor.is_empty() {
        records_url
            .query_pairs_mut()
            .append_pair("page_token", &input.cursor);
    }
    let mut body = json!({"automatic_fields":true});
    if !input.status.is_empty() {
        body["filter"] = json!({"conjunction":"and","conditions":[
            {"field_name":input.platform.status_field(),"operator":"is","value":[input.status]}
        ]});
    }
    let response = authorized_post(profile, &records_url, &body, transport, access)?;
    if !input.status.is_empty() && response.data["code"].as_i64() == Some(1254018) {
        return Err(format!(
            "飞书记录读取失败（错误码 1254018：目标数据表缺少「{}」字段，或分表 Table ID / App Token 配置与目标表不匹配）",
            input.platform.status_field()
        ));
    }
    ensure_success(&response, "飞书记录读取失败")?;
    Ok(response.data["data"].clone())
}

fn page_cursor(data: &Value, input_cursor: &str) -> Result<Option<String>, String> {
    let more = data["has_more"]
        .as_bool()
        .ok_or("飞书返回的分页状态无效")?;
    Ok(if more {
        Some(
            data["page_token"]
                .as_str()
                .filter(|text| !text.is_empty() && *text != input_cursor && valid_text(text, 2000))
                .ok_or("飞书返回的分页标识无效")?.to_owned(),
        )
    } else {
        None
    })
}

pub(super) struct ScheduleRow {
    pub(super) platform: Platform,
    pub(super) record: Value,
    pub(super) fingerprint: String,
}

pub(super) fn schedule_rows(
    backend: &Backend, project: &str, required: &[Platform],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Vec<ScheduleRow>, String> {
    let settings = apply_settings(backend, project, SettingsAction::Read)?;
    let mut rows = Vec::new();
    let mut shared_generation = None;
    for (platform, key) in [(Platform::Xiaohongshu,"xiaohongshuTableId"),(Platform::Douyin,"douyinTableId")] {
        let has_table = [&settings[key], &settings["tableId"]].into_iter()
            .any(|field| field.as_str().is_some_and(|value| !value.is_empty()));
        if !has_table && !required.contains(&platform) {
            continue;
        }
        guard()?;
        let (profile, generation) = connection::resolve(backend, platform)?;
        if shared_generation.replace(generation).is_some_and(|previous| previous != generation) {
            return Err("飞书连接已更新，请重新校验排期".into());
        }
        let check = || -> Result<(), String> {
            guard()?;
            if !connection::unchanged(backend, generation) {
                return Err("飞书连接已更新，请重新校验排期".into());
            }
            Ok(())
        };
        let post = |url: &Url, access: Option<&str>, data: &Value| {
            check()?;
            let response = transport::post(url, access, data)?;
            check()?;
            Ok(response)
        };
        rows.extend(schedule_pages(&profile, project, platform, &post)?);
    }
    guard()?;
    if shared_generation.is_some_and(|generation| !connection::unchanged(backend, generation)) {
        return Err("飞书连接已更新，请重新校验排期".into());
    }
    Ok(rows)
}

fn schedule_pages(
    profile: &Profile, project: &str, platform: Platform,
    post: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
) -> Result<Vec<ScheduleRow>, String> {
    let mut query = RecordQuery { project:project.into(), platform, limit:100, cursor:String::new(), status:String::new() };
    let mut access = None;
    let mut cursors = std::collections::HashSet::new();
    let mut ids = std::collections::HashSet::new();
    let mut result = Vec::new();
    for _ in 0..1000 {
        let data = fetch_page_data(profile, &query, post, &mut access)?;
        for item in data["items"].as_array().ok_or("飞书排期记录格式无效")? {
            let public = record(item, platform)?;
            let id = public["recordId"].as_str().ok_or("飞书排期记录编号无效")?;
            if !ids.insert(id.to_owned()) { return Err("飞书排期分页返回重复记录".into()); }
            let digest = &item["fields"]["导入指纹"];
            let fingerprint = text(digest.get("value").unwrap_or(digest));
            result.push(ScheduleRow {platform, record:public, fingerprint});
        }
        let Some(cursor) = page_cursor(&data, &query.cursor)? else { return Ok(result); };
        if !cursors.insert(cursor.clone()) { return Err("飞书排期分页位置重复".into()); }
        query.cursor = cursor;
    }
    Err("飞书排期记录超过本次读取上限".into())
}

fn authorized_post(
    profile: &Profile,
    url: &Url,
    body: &Value,
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
    access: &mut Option<String>,
) -> Result<Reply, String> {
    if access.is_none() {
        *access = Some(tenant_token(profile, transport)?);
    }
    let reply = match transport(url, access.as_deref(), body) {
        Ok(reply) if reply.status == 401 => {
            *access = Some(tenant_token(profile, transport)?);
            transport(url, access.as_deref(), body)
        }
        Ok(reply) if matches!(reply.status, 408 | 429 | 502 | 503 | 504) => {
            std::thread::sleep(Duration::from_secs(2));
            transport(url, access.as_deref(), body)
        }
        other => other,
    }?;
    let mut reply = reply;
    for seconds in [2, 5] {
        if !matches!(reply.data["code"].as_i64(), Some(1254607 | 1254290)) { break; }
        std::thread::sleep(Duration::from_secs(seconds));
        reply = transport(url, access.as_deref(), body)?;
    }
    Ok(reply)
}

fn tenant_token(
    profile: &Profile,
    transport: &impl Fn(&Url, Option<&str>, &Value) -> Result<Reply, String>,
) -> Result<String, String> {
    let auth_url = Url::parse(&format!(
        "{FEISHU}/open-apis/auth/v3/tenant_access_token/internal"
    ))
    .map_err(|_| "飞书验证地址无效")?;
    let reply = transport(
        &auth_url,
        None,
        &json!({"app_id":profile.app_id,"app_secret":profile.app_secret}),
    )?;
    ensure_success(&reply, "飞书应用认证未通过")?;
    id_field(&reply.data["tenant_access_token"]).ok_or_else(|| "飞书未返回有效访问令牌".into())
}

pub(super) fn verify_connection(backend: &Backend) -> Result<(), String> {
    let (profile, generation) = connection::resolve(backend, Platform::Xiaohongshu)
        .or_else(|_| connection::resolve(backend, Platform::Douyin))?;
    tenant_token(&profile, &transport::post)?;
    if !connection::unchanged(backend, generation) {
        return Err("飞书连接已变化，请重新检查".into());
    }
    Ok(())
}

fn ensure_success(reply: &Reply, message: &str) -> Result<(), String> {
    if (200..300).contains(&reply.status) && reply.data["code"] == 0 {
        return Ok(());
    }
    let http_status = reply.status;
    let code = reply.data["code"].as_i64();
    Err(code.map_or_else(
        || format!("{message}（HTTP {http_status}）"),
        |code| format!("{message}（错误码 {code}）"),
    ))
}

fn record(value: &Value, platform: Platform) -> Result<Value, String> {
    let id = value["record_id"]
        .as_str()
        .filter(|value| valid_id(value))
        .ok_or("飞书记录编号无效")?;
    let fields = value["fields"].as_object().ok_or("飞书记录缺少字段")?;
    let field = |name: &str| fields.get(name).unwrap_or(&Value::Null);
    let select = |name: &str| -> Result<String, String> {
        let item = field(name);
        if item.is_array() {
            return Err(format!("请将飞书字段「{name}」设为单选"));
        }
        Ok(item
            .as_str()
            .or_else(|| item["text"].as_str())
            .unwrap_or_default()
            .to_owned())
    };
    let content_type = select("内容类型")?;
    let channel = select("小红书发布渠道")?;
    let publish_time = date(field("发布时间"));
    let mut output = json!({
        "recordId":id,"title":text(field("标题")),"description":text(field("正文")),
        "tags":tags(field("标签")),"contentType":if content_type.is_empty() {"图文"} else {&content_type},
        "attachments":attachment_metadata(field("素材")),"videoCover":attachment_metadata(field("视频封面")),
        "xiaohongshuAccount":select("小红书账号")?,"douyinAccount":select("抖音账号")?,
        "xiaohongshuPublishChannel":if channel.is_empty() {"蚁小二"} else {&channel},
        "xiaohongshuStatus":select("小红书发布状态")?,"douyinStatus":select("抖音发布状态")?,
        "publishTimeDisplay":publish_time.as_deref().map(super::display_time),
        "publishTime":publish_time,
        "published":select("发布状态")? == "已发布","note":text(field("备注")),
        "topic":text(field("笔记主题")),"platform":platform.name(),
        "musicKeyword":text(field("配乐关键词")),"musicSongName":text(field("指定歌曲名")),
        "createdTime":value["created_time"].as_i64().unwrap_or(0),
        "modifiedTime":value["last_modified_time"].as_i64().or_else(|| value["modified_time"].as_i64()),
        "serverModifiedTime":value["last_modified_time"].as_i64(),
    });
    use sha2::{Digest, Sha256};
    let attachments = |key: &str| {
        field(key)
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| {
                json!([
                    entry["file_token"],
                    entry["name"],
                    entry["size"],
                    entry["type"]
                ])
            })
            .collect::<Vec<_>>()
    };
    // URL signatures are renewed by Feishu; stable file tokens identify the selected materials.
    let semantic_fields = [
        "recordId",
        "title",
        "description",
        "tags",
        "contentType",
        "xiaohongshuAccount",
        "douyinAccount",
        "xiaohongshuPublishChannel",
        "xiaohongshuStatus",
        "douyinStatus",
        "published",
        "publishTime",
        "topic",
        "note",
        "platform",
        "musicKeyword",
        "musicSongName",
    ]
    .into_iter()
    .map(|key| &output[key])
    .collect::<Vec<_>>();
    let mut material = vec![
        json!(semantic_fields),
        json!(attachments("素材")),
        json!(attachments("视频封面")),
    ];
    if platform == Platform::Xiaohongshu {
        if let Some(sku) = product_sku(field("小红书挂车规格ID"))? {
            material.push(json!(sku));
            output["xiaohongshuCartSkuId"] = json!(sku);
        }
    }
    let material = Value::Array(material);
    output["recordFingerprint"] = json!(format!(
        "{:x}",
        Sha256::digest(material.to_string().as_bytes())
    ));
    let core_fields = [
        "title",
        "description",
        "tags",
        "contentType",
        "xiaohongshuAccount",
        "douyinAccount",
        "xiaohongshuPublishChannel",
        "publishTime",
        "topic",
        "musicKeyword",
        "musicSongName",
        "xiaohongshuCartSkuId",
    ]
    .into_iter()
    .map(|key| &output[key])
    .collect::<Vec<_>>();
    let file_tokens = |key: &str| {
        field(key)
            .as_array()
            .into_iter()
            .flatten()
            .map(|entry| &entry["file_token"])
            .collect::<Vec<_>>()
    };
    let core = json!([core_fields, file_tokens("素材"), file_tokens("视频封面")]);
    output["coreFingerprint"] =
        json!(format!("{:x}", Sha256::digest(core.to_string().as_bytes())));
    Ok(output)
}

fn product_sku(raw: &Value) -> Result<Option<String>, String> {
    const INVALID: &str = "飞书「小红书挂车规格ID」格式无效，请核对原记录";
    if raw.get("value").is_some() && raw.get("text").is_some() {
        return Err(INVALID.into());
    }
    let raw = raw.get("value").unwrap_or(raw);
    let part = |value: &Value| {
        value
            .as_str()
            .or_else(|| value["text"].as_str())
            .map(str::to_owned)
    };
    let sku = match raw {
        Value::Null => return Ok(None),
        Value::Array(parts) => parts
            .iter()
            .map(part)
            .collect::<Option<String>>()
            .ok_or(INVALID)?,
        Value::Number(id) if id.is_u64() => id.to_string(),
        _ => part(raw).ok_or(INVALID)?,
    };
    let sku = sku.trim();
    if sku.is_empty() {
        return Ok(None);
    }
    if sku.len() > 128 || !valid_id(sku) {
        return Err(INVALID.into());
    }
    Ok(Some(sku.to_owned()))
}

#[cfg(test)]
#[test]
fn publishing_preparation_batches_only_requested_records_with_stable_materials() {
    let profile = Profile {
        app_id: "fixture-app".into(),
        app_secret: "fixture-secret".into(),
        app_token: "fixture-base".into(),
        table_id: "fixture-table".into(),
    };
    let fixture = |id: &str, file: &str, link: &str| {
        json!({"record_id":id,"fields":{
            "标题":"待核对样例","发布时间":1795000000000_i64,"小红书账号":"样例号","小红书发布状态":"待发布",
            "素材":[{"name":"封面.png","file_token":file,"tmp_url":link}]
        }})
    };
    let same = record(
        &fixture("rec-one", "asset-a", "url-first"),
        Platform::Xiaohongshu,
    )
    .unwrap();
    let twice = record(
        &fixture("rec-one", "asset-a", "url-renewed"),
        Platform::Xiaohongshu,
    )
    .unwrap();
    let changed = record(
        &fixture("rec-one", "asset-b", "url-first"),
        Platform::Xiaohongshu,
    )
    .unwrap();
    assert_eq!(
        same["recordFingerprint"],
        "a97b4201a0611ee45423f313b77399bf37e3be23fd9b11118a340a5f6d2daaee"
    );
    assert_eq!(same["recordFingerprint"], twice["recordFingerprint"]);
    assert_ne!(same["recordFingerprint"], changed["recordFingerprint"]);
    let mut with_card = fixture("rec-one", "asset-a", "url-first");
    with_card["fields"]["小红书挂车规格ID"] = json!("");
    let empty = record(&with_card, Platform::Xiaohongshu).unwrap();
    assert_eq!(same, empty);
    with_card["fields"]["小红书挂车规格ID"] = json!([{"text":"sku-1"}]);
    let card = record(&with_card, Platform::Xiaohongshu).unwrap();
    assert_eq!(card["xiaohongshuCartSkuId"], "sku-1");
    assert_ne!(card["recordFingerprint"], same["recordFingerprint"]);
    assert!(record(&with_card, Platform::Douyin).unwrap()["xiaohongshuCartSkuId"].is_null());
    for invalid in [
        json!({"name":"规格值"}),
        json!({"value":null,"text":"sku-1"}),
        json!([{"text":"sku-1"},{"name":"异常"}]),
        json!("sku 1"),
    ] {
        with_card["fields"]["小红书挂车规格ID"] = invalid;
        assert!(record(&with_card, Platform::Xiaohongshu)
            .unwrap_err()
            .contains("小红书挂车规格ID"));
    }
    let ids = vec!["rec-one".into()];
    let loaded = fetch_selected(&profile,Platform::Xiaohongshu,&ids,false,&|url,token,body| {
        if url.path().ends_with("/internal") {
            assert!(token.is_none());
            return Ok(Reply {status:200,data:json!({"code":0,"tenant_access_token":"fixture-access"})});
        }
        assert!(url.path().ends_with("/records/batch_get"));
        assert_eq!(body, &json!({"record_ids":["rec-one"],"automatic_fields":true}));
        assert_eq!(token,Some("fixture-access"));
        Ok(Reply {status:200,data:json!({"code":0,"data":{"records":[fixture("rec-one","asset-a","url-renewed")]}})})
    }).unwrap();
    assert_eq!(loaded[0]["recordFingerprint"], same["recordFingerprint"]);
    assert!(!json!(loaded).to_string().contains("asset-a"));
    let wrong = fetch_selected(&profile, Platform::Xiaohongshu, &ids, false, &|url, _, _| {
        let data = if url.path().ends_with("/internal") {
            json!({"code":0,"tenant_access_token":"fixture-access"})
        } else {
            json!({"code":0,"data":{"records":[fixture("wrong-id","asset-a","url-first")]}})
        };
        Ok(Reply { status: 200, data })
    });
    assert!(wrong.is_err());
}

#[cfg(test)]
#[test]
fn feishu_batch_confirmation_distinguishes_absence_from_failed_readback() {
    let profile = Profile {
        app_id: "example-app".into(),
        app_secret: "fixture-key".into(),
        app_token: "example-base".into(),
        table_id: "tbl-example".into(),
    };
    let ids = vec!["rec-present".into(), "rec-deleted".into()];
    let transport = |url: &Url, _: Option<&str>, _: &Value| {
        let data = if url.path().ends_with("/tenant_access_token/internal") {
            json!({"code":0,"tenant_access_token":"example-access"})
        } else {
            json!({"code":0,"data":{"records":[{
                "record_id":"rec-present","fields":{"小红书发布状态":"待发布"}
            }]}})
        };
        Ok(Reply { status: 200, data })
    };
    let rows = fetch_selected(&profile, Platform::Xiaohongshu, &ids, true, &transport).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["recordId"], "rec-present");
    assert!(fetch_selected(&profile, Platform::Xiaohongshu, &ids, false, &transport)
        .unwrap_err().contains("已删除或移出"));
    assert!(fetch_selected(&profile, Platform::Xiaohongshu, &ids, true, &|_, _, _| {
        Err("模拟回读网络失败".into())
    }).is_err());
}

#[cfg(test)]
#[test]
fn core_fingerprint_uses_business_fields_and_file_tokens() {
    let raw = json!({"record_id":"rec-one","last_modified_time":100,"fields":{
        "标题":"原文","发布时间":1795000000000_i64,"小红书账号":"样例号","小红书发布状态":"待发布",
        "素材":[{"name":"图片.png","file_token":"asset-a","size":100,"type":"image/png"}],
        "视频封面":[{"name":"封面.png","file_token":"cover-a"}]
    }});
    let original = record(&raw, Platform::Xiaohongshu).unwrap();
    let mut workflow = raw.clone();
    workflow["record_id"] = json!("rec-two");
    workflow["last_modified_time"] = json!(200);
    workflow["fields"]["小红书发布状态"] = json!("发布失败");
    workflow["fields"]["抖音发布状态"] = json!("已发布");
    workflow["fields"]["发布状态"] = json!("已发布");
    workflow["fields"]["备注"] = json!("发布回执");
    workflow["fields"]["素材"] = json!([
        {"name":"新文件名.png","file_token":"asset-a","size":200,"type":"image/jpeg","tmp_url":"renewed"}
    ]);
    let changed = record(&workflow, Platform::Xiaohongshu).unwrap();
    assert_ne!(changed["recordFingerprint"], original["recordFingerprint"]);
    assert_eq!(changed["coreFingerprint"], original["coreFingerprint"]);

    for (field, value) in [
        ("标题", json!("新标题")),
        ("正文", json!("新正文")),
        ("标签", json!(["新标签"])),
        ("内容类型", json!("视频")),
        ("小红书账号", json!("新账号")),
        ("抖音账号", json!("抖音账号")),
        ("小红书发布渠道", json!("比特浏览器")),
        ("发布时间", json!(1795000300000_i64)),
        ("笔记主题", json!("新主题")),
        ("配乐关键词", json!("钢琴")),
        ("指定歌曲名", json!("样例歌曲")),
        ("素材", json!([{"file_token":"asset-b"}])),
        ("视频封面", json!([{"file_token":"cover-b"}])),
        ("小红书挂车规格ID", json!("sku-1")),
    ] {
        let mut edited = raw.clone();
        edited["fields"][field] = value;
        let changed = record(&edited, Platform::Xiaohongshu).unwrap();
        assert_ne!(changed["coreFingerprint"], original["coreFingerprint"], "{field}");
    }
}

fn text(value: &Value) -> String {
    if let Some(value) = value.as_str() {
        return value.to_owned();
    }
    if value.is_number() {
        return value.to_string();
    }
    if let Some(parts) = value.as_array() {
        return parts
            .iter()
            .map(|part| {
                part.as_str()
                    .or_else(|| part["text"].as_str())
                    .unwrap_or_default()
            })
            .collect();
    }
    value
        .get("value")
        .map(text)
        .or_else(|| value["text"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub(super) fn tags(value: &Value) -> Vec<String> {
    let data = value.get("value").unwrap_or(value);
    if let Some(parts) = data.as_array() {
        return parts
            .iter()
            .filter_map(|part| {
                let candidate = part.as_str().or_else(|| {
                    ["text", "name", "value", "label", "title"]
                        .iter()
                        .find_map(|key| part.get(key).and_then(Value::as_str))
                })?;
                let name = candidate.trim().trim_start_matches('#').trim();
                (!name.is_empty()).then(|| name.to_owned())
            })
            .collect();
    }
    let candidate = data
        .as_str()
        .or_else(|| {
            ["text", "name", "label", "title"]
                .iter()
                .find_map(|key| data.get(key).and_then(Value::as_str))
        })
        .unwrap_or_default();
    candidate
        .split(['#', '\n', ',', '，'])
        .map(str::trim)
        .filter(|tag| !tag.is_empty())
        .map(str::to_owned)
        .collect()
}

fn date(value: &Value) -> Option<String> {
    use time::{
        format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime,
    };
    let date = if let Some(ms) = value.as_i64() {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok()?
    } else {
        OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()?
    };
    date.checked_to_offset(time::UtcOffset::UTC)?
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .ok()
}

fn attachment_metadata(value: &Value) -> Vec<Value> {
    value.as_array().into_iter().flatten().filter_map(|attachment| {
        Some(json!({"name":attachment["name"].as_str()?,"size":attachment["size"].as_u64(),"type":attachment["type"].as_str()}))
    }).collect()
}

#[cfg(test)]
#[test]
fn feishu_readback_preserves_platform_pagination_and_keeps_credentials_in_host() {
    use std::cell::Cell;

    let input = RecordQuery::parse(Some("projectId=10111213-1415-4617-8819-202122232425&platform=douyin&limit=25&cursor=next%2Bpage&status=%E5%B7%B2%E5%8F%91%E5%B8%83")).unwrap();
    let profile = Profile {
        app_id: "example-app".into(),
        app_secret: "fixture-key".into(),
        app_token: "example-base".into(),
        table_id: "tbl-example".into(),
    };
    let requests = Cell::new(0);
    let transport = |url: &Url, token: Option<&str>, body: &Value| {
        requests.set(requests.get() + 1);
        let config = transport::contract_probe(url, token, body)?;
        if requests.get() == 1 || requests.get() == 3 {
            assert!(url.path().ends_with("/tenant_access_token/internal"));
            assert_eq!(body["app_secret"], "fixture-key");
            assert!(config.contains("fixture-key"));
            return Ok(Reply {
                status: 200,
                data: json!({"code":0,"tenant_access_token":"example-access"}),
            });
        }
        assert!(url.path().ends_with("/tables/tbl-example/records/search"));
        assert!(url
            .query_pairs()
            .any(|(name, value)| name == "page_token" && value == "next+page"));
        assert!(url
            .query_pairs()
            .any(|(name, value)| name == "page_size" && value == "25"));
        assert_eq!(
            body["filter"]["conditions"][0]["field_name"],
            "抖音发布状态"
        );
        assert_eq!(body["filter"]["conditions"][0]["value"][0], "已发布");
        assert_eq!(token, Some("example-access"));
        if requests.get() == 2 {
            return Ok(Reply {
                status: 401,
                data: Value::Null,
            });
        }
        Ok(Reply {
            status: 200,
            data: json!({"code":0,"data":{"items":[{
            "record_id":"rec-example","last_modified_time":1795000000000_i64,"fields":{
                "标题":[{"text":"旧文案"},{"text":" 样例"}],"正文":{"value":[{"text":"正文"}]},
                "标签":"#标签甲，标签乙","抖音账号":{"text":"示例号"},"抖音发布状态":"已发布",
                "发布时间":1795000000000_i64,
                "素材":[{"name":"封面.png","size":100,"file_token":"fixture-attachment","tmp_url":"private-download"}]
            }
        }], "has_more":true,"page_token":"second"}}),
        })
    };
    let result = fetch_records(&profile, &input, transport).unwrap();
    assert_eq!(requests.get(), 4);
    let record = &result["records"][0];
    assert_eq!(record["title"], "旧文案 样例");
    assert_eq!(record["description"], "正文");
    assert_eq!(record["tags"], json!(["标签甲", "标签乙"]));
    assert_eq!(record["platform"], "抖音");
    assert_eq!(record["douyinAccount"], "示例号");
    assert_eq!(record["attachments"][0]["name"], "封面.png");
    assert_eq!(record["publishTime"].as_str().unwrap().len(), 24);
    assert_eq!(result["nextCursor"], "second");
    let dto = result.to_string();
    for value in [
        "fixture-key",
        "example-access",
        "fixture-attachment",
        "private-download",
        "example-base",
    ] {
        assert!(!dto.contains(value));
    }
    assert!(transport::contract_probe(
        &Url::parse("https://example.org/").unwrap(),
        Some("example-access"),
        &json!({})
    )
    .is_err());
}

#[cfg(test)]
#[test]
fn platform_configured_skips_unconfigured_douyin_but_reports_malformed_or_half_config() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = dunce::canonicalize(temp.path()).unwrap();
    let state_dir = app_data.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();

    // 1. 仅配置小红书分表，未配抖音分表也未配默认表 -> 小红书 true，抖音 false（不报错）
    std::fs::write(
        state_dir.join("settings.json"),
        serde_json::to_vec(&json!({
            "integrations": {
                "zhifa": {
                    "feishu": {
                        "appId": "cli_validapp",
                        "tableId": "",
                        "tables": {
                            "xiaohongshu": { "tableId": "tbl_xhs" },
                            "douyin": { "tableId": "" }
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let mut conn = connection::ConnectionState::default();
    conn.insert_test_slot("feishuAppSecret", "secret-val");
    conn.insert_test_slot("xiaohongshuAppToken", "app_xhs_token");
    assert_eq!(
        platform_configured_in(&app_data, Platform::Xiaohongshu, &conn).unwrap(),
        true
    );
    assert_eq!(
        platform_configured_in(&app_data, Platform::Douyin, &conn).unwrap(),
        false
    );

    // 2. 抖音只填了 appToken 没填 tableId（半配置） -> 必须报错不吞错
    conn.insert_test_slot("douyinAppToken", "app_dy_token");
    assert!(platform_configured_in(&app_data, Platform::Douyin, &conn).is_err());

    // 3. 抖音 tableId 填了非法字符且默认 tableId 也非法 -> 抖音必须报错，但不连坐已完整配置的小红书分表
    std::fs::write(
        state_dir.join("settings.json"),
        serde_json::to_vec(&json!({
            "integrations": {
                "zhifa": {
                    "feishu": {
                        "appId": "cli_validapp",
                        "tableId": "bad default!",
                        "tables": {
                            "xiaohongshu": { "tableId": "tbl_xhs" },
                            "douyin": { "tableId": "bad table id!" }
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        platform_configured_in(&app_data, Platform::Xiaohongshu, &conn).unwrap(),
        true
    );
    assert!(platform_configured_in(&app_data, Platform::Douyin, &conn).is_err());

    // 4. 纯单表模式（未配任何分表，只配通用 tableId + feishuAppToken） -> 双平台兼容启用
    std::fs::write(
        state_dir.join("settings.json"),
        serde_json::to_vec(&json!({
            "integrations": {
                "zhifa": {
                    "feishu": {
                        "appId": "cli_validapp",
                        "tableId": "tbl_default",
                        "tables": {
                            "xiaohongshu": { "tableId": "" },
                            "douyin": { "tableId": "" }
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let mut single_conn = connection::ConnectionState::default();
    single_conn.insert_test_slot("feishuAppSecret", "secret-val");
    single_conn.insert_test_slot("feishuAppToken", "app_default_token");
    assert_eq!(
        platform_configured_in(&app_data, Platform::Xiaohongshu, &single_conn).unwrap(),
        true
    );
    assert_eq!(
        platform_configured_in(&app_data, Platform::Douyin, &single_conn).unwrap(),
        true
    );

    // 5. 云端混合模式（小红书回退使用顶层默认 tableId，抖音使用独立分表 tableId） -> 双平台均须识别为启用
    std::fs::write(
        state_dir.join("settings.json"),
        serde_json::to_vec(&json!({
            "integrations": {
                "zhifa": {
                    "feishu": {
                        "appId": "cli_validapp",
                        "tableId": "tblZyWM6tXFfOrQK",
                        "tables": {
                            "xiaohongshu": { "tableId": "" },
                            "douyin": { "tableId": "tblbVz7LXgJTp2zo" }
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        platform_configured_in(&app_data, Platform::Xiaohongshu, &single_conn).unwrap(),
        true
    );
    assert_eq!(
        platform_configured_in(&app_data, Platform::Douyin, &single_conn).unwrap(),
        true
    );

    // 6. 顶层默认 tableId 与小红书分表相同，抖音分表留空 -> 仅小红书启用，抖音跳过不误扫小红书表
    std::fs::write(
        state_dir.join("settings.json"),
        serde_json::to_vec(&json!({
            "integrations": {
                "zhifa": {
                    "feishu": {
                        "appId": "cli_validapp",
                        "tableId": "tbl_xhs_same",
                        "tables": {
                            "xiaohongshu": { "tableId": "tbl_xhs_same" },
                            "douyin": { "tableId": "" }
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        platform_configured_in(&app_data, Platform::Xiaohongshu, &single_conn).unwrap(),
        true
    );
    assert_eq!(
        platform_configured_in(&app_data, Platform::Douyin, &single_conn).unwrap(),
        false
    );
}
