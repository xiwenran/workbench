use super::{
    account_slot, child, fetch_records, id_field, optional_json, private, read_profile, transport,
    valid_id, valid_text, Backend, Platform, Profile, ProjectAnchor, RecordQuery,
};
use crate::file_identity::{export_directory_is_current, identify};
use cap_fs_ext::DirExt;
use cap_std::{
    ambient_authority,
    fs::{Dir, DirBuilder},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::File,
    io::{self, ErrorKind, Write},
    path::Path,
};
use uuid::Uuid;

const VAULT: &str = "local-credentials-v3";
#[cfg(windows)]
mod windows_private;
#[cfg(windows)]
pub(super) use windows_private::verify_windows_private;
const SLOTS: [&str; 4] = [
    "feishuAppSecret",
    "feishuAppToken",
    "xiaohongshuAppToken",
    "douyinAppToken",
];

#[derive(Default)]
pub(in crate::backend) struct ConnectionState {
    temporary: HashMap<&'static str, String>,
    generation: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum SettingsAction {
    Read,
    SaveFields {
        fields: PublicFields,
    },
    SetEntry {
        slot: String,
        input: String,
        remember: bool,
    },
    RestoreSaved {
        slot: String,
    },
    Check {
        platform: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PublicFields {
    app_id: String,
    table_id: String,
    wiki_url: String,
    xiaohongshu_table_id: String,
    douyin_table_id: String,
}

impl PublicFields {
    fn validated(&self) -> Result<Value, String> {
        for value in [
            &self.app_id,
            &self.table_id,
            &self.xiaohongshu_table_id,
            &self.douyin_table_id,
        ] {
            if !value.trim().is_empty() && !valid_id(value.trim()) {
                return Err("飞书应用或数据表编号无效".into());
            }
        }
        let wiki = self.wiki_url.trim();
        if !valid_text(wiki, 2048)
            || (!wiki.is_empty()
                && !url::Url::parse(wiki).ok().is_some_and(|url| {
                    url.scheme() == "https"
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.host().is_some()
                }))
        {
            return Err("飞书文档链接应为有效的 HTTPS 地址".into());
        }
        Ok(json!({
            "appId":self.app_id.trim(),"tableId":self.table_id.trim(),"wikiUrl":wiki,
            "tables":{"xiaohongshu":{"tableId":self.xiaohongshu_table_id.trim()},
                      "douyin":{"tableId":self.douyin_table_id.trim()}},
        }))
    }
}

impl ConnectionState {
    pub(in crate::backend::publishing) fn read_slot(
        &self,
        vault: Result<Option<&Dir>, &String>,
        slot: &'static str,
    ) -> Result<Option<String>, String> {
        if let Some(value) = self.temporary.get(slot) {
            return Ok(Some(value.clone()));
        }
        vault
            .map_err(Clone::clone)?
            .map_or(Ok(None), |vault| account_slot(vault, slot))
    }

    pub(in crate::backend::publishing) fn generation(&self) -> u64 {
        self.generation
    }

    pub(in crate::backend::publishing) fn change_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    pub(in crate::backend::publishing) fn set_yixiaoer_key(
        &mut self,
        app_data: &Path,
        value: &str,
        remember: bool,
    ) -> Result<(), String> {
        let value = value.trim();
        if value.is_empty() || !valid_text(value, 8192) {
            return Err("蚁小二 API Key 格式无效".into());
        }
        if remember {
            persist_slot(app_data, "yixiaoerApiKey", value)?;
            self.temporary.remove("yixiaoerApiKey");
        } else {
            self.temporary.insert("yixiaoerApiKey", value.into());
        }
        self.change_generation();
        Ok(())
    }

    pub(in crate::backend::publishing) fn is_yixiaoer_session(&self) -> bool {
        self.temporary.contains_key("yixiaoerApiKey")
    }

    pub(in crate::backend::publishing) fn restore_yixiaoer_key(&mut self) {
        self.temporary.remove("yixiaoerApiKey");
        self.change_generation();
    }

    #[cfg(test)]
    pub(super) fn insert_test_slot(&mut self, slot: &'static str, value: &str) {
        self.temporary.insert(slot, value.into());
    }
}

pub(in crate::backend::publishing) fn integration_state(
    backend: &Backend,
) -> Result<std::sync::MutexGuard<'_, ConnectionState>, String> {
    backend
        .publishing_feishu
        .lock()
        .map_err(|_| "发布连接暂不可用".into())
}

pub(in crate::backend) fn read_settings_root(
    app_data: &Path,
) -> Result<(Value, Result<Option<Dir>, String>), String> {
    let (root, identity) = open_root(app_data)?;
    let metadata = child(&root, "state")?;
    let settings = optional_json(metadata.as_ref(), "settings.json")?.unwrap_or_default();
    let vault = open_vault(&root);
    if !export_directory_is_current(app_data, &identity) {
        return Err("工作台配置目录已变化".into());
    }
    Ok((settings, vault))
}

pub(super) fn resolve(backend: &Backend, platform: Platform) -> Result<(Profile, u64), String> {
    let state = backend
        .publishing_feishu
        .lock()
        .map_err(|_| "飞书连接暂不可读")?;
    let profile = read_profile(&backend.engine.app_data, platform, &state)?;
    Ok((profile, state.generation))
}

pub(super) fn unchanged(backend: &Backend, generation: u64) -> bool {
    backend
        .publishing_feishu
        .lock()
        .is_ok_and(|state| state.generation == generation)
}

pub(in crate::backend) fn apply_settings(
    backend: &Backend,
    project: &str,
    action: SettingsAction,
) -> Result<Value, String> {
    if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let recorded_root = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
    let check_root = || {
        if recorded_root.current(backend, project) {
            Ok(())
        } else {
            Err("发布工作区已变化，请重新打开连接设置".to_owned())
        }
    };
    let app_data = &backend.engine.app_data;
    if let SettingsAction::Check { platform } = action {
        let platform = match platform.as_str() {
            "xiaohongshu" => Platform::Xiaohongshu,
            "douyin" => Platform::Douyin,
            _ => return Err("请选择小红书或抖音".into()),
        };
        let (profile, generation) = resolve(backend, platform)?;
        check_root()?;
        fetch_records(
            &profile,
            &RecordQuery {
                project: project.into(),
                platform,
                cursor: String::new(),
                limit: 1,
                status: String::new(),
            },
            transport::post,
        )?;
        check_root()?;
        if !unchanged(backend, generation) {
            return Err("飞书连接已变化，请重新检查".into());
        }
        return Ok(json!({"connected":true}));
    }

    let mut state = backend
        .publishing_feishu
        .lock()
        .map_err(|_| "飞书连接暂不可写")?;
    check_root()?;
    match action {
        SettingsAction::Read => (),
        SettingsAction::SaveFields { fields } => {
            let fields = fields.validated()?;
            backend
                .workspace
                .save_publishing_feishu_fields(&fields)
                .map_err(|_| "飞书编号未保存，原配置已保留")?;
            state.generation = state.generation.wrapping_add(1);
        }
        SettingsAction::SetEntry {
            slot,
            input,
            remember,
        } => {
            let slot = known_slot(&slot)?;
            let input = input.trim();
            if input.is_empty()
                || !valid_text(input, 8192)
                || (slot != "feishuAppSecret" && !valid_id(input))
            {
                return Err("飞书连接凭据格式无效".into());
            }
            if remember {
                persist_slot(app_data, slot, input)?;
                state.temporary.remove(slot);
            } else {
                state.temporary.insert(slot, input.into());
            }
            state.generation = state.generation.wrapping_add(1);
        }
        SettingsAction::RestoreSaved { slot } => {
            let slot = known_slot(&slot)?;
            state.temporary.remove(slot);
            state.generation = state.generation.wrapping_add(1);
        }
        SettingsAction::Check { .. } => unreachable!(),
    }
    public_settings(app_data, &state)
}

fn known_slot(input: &str) -> Result<&'static str, String> {
    SLOTS
        .into_iter()
        .find(|slot| *slot == input)
        .ok_or_else(|| "飞书连接字段无效".into())
}

fn public_settings(app_data: &Path, state: &ConnectionState) -> Result<Value, String> {
    let (root, _) = open_root(app_data)?;
    let metadata = child(&root, "state")?;
    let settings = optional_json(metadata.as_ref(), "settings.json")?.unwrap_or_default();
    let feishu = &settings["integrations"]["zhifa"]["feishu"];
    let vault = open_vault(&root);
    let metadata = |field: &Value| id_field(field).unwrap_or_default();
    let mut entries = serde_json::Map::new();
    for slot in SLOTS {
        let source = if state.temporary.contains_key(slot) {
            "session"
        } else {
            match state.read_slot(vault.as_ref().map(Option::as_ref), slot) {
                Ok(Some(_)) => "saved",
                Ok(None) => "absent",
                Err(_) => "unreadable",
            }
        };
        entries.insert(slot.into(), json!(source));
    }
    let document = feishu["wikiUrl"]
        .as_str()
        .filter(|url| valid_text(url, 2048))
        .unwrap_or_default();
    Ok(json!({
        "appId": metadata(&feishu["appId"]),"tableId": metadata(&feishu["tableId"]),
        "xiaohongshuTableId": metadata(&feishu["tables"]["xiaohongshu"]["tableId"]),
        "douyinTableId": metadata(&feishu["tables"]["douyin"]["tableId"]),
        "wikiUrl":document,"entries":entries,
    }))
}

fn open_root(path: &Path) -> Result<(Dir, crate::file_identity::Identity), String> {
    let dir =
        Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| "工作台配置目录不可读取")?;
    let file = dir
        .try_clone()
        .map_err(|_| "工作台配置目录无法核对")?
        .into_std_file();
    let id = identify(&file).map_err(|_| "工作台配置目录无法核对")?;
    if !export_directory_is_current(path, &id) {
        return Err("工作台配置目录已变化".into());
    }
    Ok((dir, id))
}

pub(super) fn open_vault(root: &Dir) -> Result<Option<Dir>, String> {
    let vault = child(root, VAULT)?;
    if let Some(dir) = &vault {
        let file = dir
            .try_clone()
            .map_err(|_| "飞书连接目录无法核对")?
            .into_std_file();
        private(&file, true)?;
    }
    Ok(vault)
}

fn persist_slot(app_data: &Path, slot: &'static str, input: &str) -> Result<(), String> {
    persist_account_slot(app_data, slot, Some(input))
}

pub(in crate::backend) fn persist_account_slot(app_data: &Path, slot: &'static str, input: Option<&str>) -> Result<(), String> {
    let (root, root_id) = open_root(app_data)?;
    let path = app_data.join(VAULT);
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    #[cfg(not(unix))]
    let _ = &mut builder;
    match root.create_dir_with(VAULT, &builder) {
        Ok(()) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err("无法建立飞书连接保存目录".into()),
    }
    let vault = root
        .open_dir_nofollow(VAULT)
        .map_err(|_| "飞书连接保存目录无效")?;
    let handle = vault
        .try_clone()
        .map_err(|_| "飞书连接目录无法核对")?
        .into_std_file();
    private(&handle, true)?;
    let vault_id = identify(&handle).map_err(|_| "飞书连接目录无法核对")?;
    let current = || {
        export_directory_is_current(app_data, &root_id)
            && export_directory_is_current(&path, &vault_id)
    };
    if !current() {
        return Err("飞书连接保存目录已变化".into());
    }
    let destination = path.join(format!("{slot}.json"));
    let mut temporary = tempfile::Builder::new()
        .make_in(&path, private_new_file)
        .map_err(|_| "无法创建仅当前账户可读的连接文件")?;
    if !current() {
        return Err("飞书连接保存目录已变化".into());
    }
    private(temporary.as_file(), false)?;
    let receipt = json!({"version":3,"slot":slot,"revision":Uuid::new_v4().to_string(),"mode":"remember","key":input});
    serde_json::to_writer(&mut temporary, &receipt).map_err(|_| "无法保存飞书连接")?;
    temporary
        .flush()
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| "无法保存飞书连接")?;
    if !current() {
        return Err("飞书连接保存目录已变化".into());
    }
    temporary
        .persist(destination)
        .map_err(|_| "无法保存飞书连接")?;
    Ok(())
}

#[cfg(unix)]
pub(in crate::backend) fn private_new_file(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(test)]
#[test]
fn feishu_settings_round_trip_legacy_format_and_keep_entry_values_host_only() {
    use crate::workspace::Workspace;
    let temporary = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temporary.path()).unwrap();
    let workspace = Workspace::new(root.clone(), root.clone());
    std::fs::create_dir(root.join("state")).unwrap();
    std::fs::write(
        root.join("state/settings.json"),
        json!({
            "workspaceName":"隔离测试","hiddenSidebarModules":["video"],
            "integrations":{"zhifa":{"otherField":42}}
        })
        .to_string(),
    )
    .unwrap();
    let fields = PublicFields {
        app_id: "test-app".into(),
        table_id: "tbl-default".into(),
        wiki_url: String::new(),
        xiaohongshu_table_id: "tbl-xhs".into(),
        douyin_table_id: String::new(),
    };
    workspace
        .save_publishing_feishu_fields(&fields.validated().unwrap())
        .unwrap();
    let saved_settings: Value =
        serde_json::from_slice(&std::fs::read(root.join("state/settings.json")).unwrap()).unwrap();
    assert_eq!(saved_settings["hiddenSidebarModules"][0], "video");
    assert_eq!(saved_settings["integrations"]["zhifa"]["otherField"], 42);
    persist_slot(&root, "feishuAppSecret", "fixture-application-value").unwrap();
    persist_slot(&root, "feishuAppToken", "fixture-default-table").unwrap();
    persist_slot(&root, "xiaohongshuAppToken", "fixture-xhs-table").unwrap();

    let mut state = ConnectionState::default();
    state
        .temporary
        .insert("xiaohongshuAppToken", "fixture-session-table".into());
    let view = public_settings(&root, &state).unwrap();
    assert_eq!(view["entries"]["feishuAppSecret"], "saved");
    assert_eq!(view["entries"]["xiaohongshuAppToken"], "session");
    assert_eq!(view["entries"]["douyinAppToken"], "absent");
    assert_eq!(view["xiaohongshuTableId"], "tbl-xhs");
    assert!(!view.to_string().contains("fixture-"));
    let selected = read_profile(&root, Platform::Xiaohongshu, &state).unwrap();
    assert_eq!(selected.table_id, "tbl-xhs");
    assert_eq!(selected.app_token, "fixture-session-table");
    let selected = read_profile(&root, Platform::Xiaohongshu, &ConnectionState::default()).unwrap();
    assert_eq!(selected.app_token, "fixture-xhs-table");
    let fallback = read_profile(&root, Platform::Douyin, &state).unwrap();
    assert_eq!(fallback.table_id, "tbl-default");
    assert_eq!(fallback.app_token, "fixture-default-table");

    // 仅配置平台分表 tableId、未单设分表 appToken 时，应保留分表 tableId 并复用默认 feishuAppToken
    let shared_base_fields = PublicFields {
        app_id: "test-app".into(),
        table_id: "tbl-default".into(),
        wiki_url: String::new(),
        xiaohongshu_table_id: "tbl-xhs".into(),
        douyin_table_id: "tbl-douyin".into(),
    };
    workspace
        .save_publishing_feishu_fields(&shared_base_fields.validated().unwrap())
        .unwrap();
    let shared_douyin = read_profile(&root, Platform::Douyin, &state).unwrap();
    assert_eq!(shared_douyin.table_id, "tbl-douyin");
    assert_eq!(shared_douyin.app_token, "fixture-default-table");
}

#[cfg(windows)]
pub(in crate::backend) fn private_new_file(path: &Path) -> io::Result<File> {
    use std::{
        os::windows::{ffi::OsStrExt, io::FromRawHandle},
        ptr,
    };
    use windows_sys::Win32::{
        Foundation::{LocalFree, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::{
            CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_SHARE_DELETE, FILE_SHARE_READ,
        },
    };
    let path = path
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    // A protected DACL with full access for the owner and SYSTEM.
    let sddl = "D:P(A;;FA;;;OW)(A;;FA;;;SY)"
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    let mut descriptor = ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    let error = (handle == INVALID_HANDLE_VALUE).then(io::Error::last_os_error);
    unsafe { LocalFree(descriptor) };
    if let Some(error) = error {
        Err(error)
    } else {
        Ok(unsafe { File::from_raw_handle(handle) })
    }
}
