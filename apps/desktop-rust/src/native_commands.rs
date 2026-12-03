use crate::backend::document_export::StopToken;
use crate::workspace::RongjingOutputSlot;
use serde_json::{json, Value};
use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{Arc, Mutex},
};
use tauri::{State, Url, WebviewWindow};
use uuid::Uuid;

#[path = "native_clipboard.rs"]
mod clipboard;

pub struct TrustedOrigin(pub Url);

#[derive(Clone, Default)]
pub(crate) struct WindowConversation(Arc<Mutex<Option<String>>>);

#[derive(Clone, Default)]
pub(crate) struct WindowSnapshot(Arc<Mutex<Option<SnapshotChoice>>>, Arc<Mutex<SnapshotListing>>);

#[derive(Default)]
struct SnapshotListing {
    revision: u64,
    #[cfg(target_os = "macos")]
    windows: HashMap<String, (std::time::Instant, crate::conversations::snapshot::SnapshotWindow)>,
}

impl SnapshotListing {
    fn clear(&mut self) -> u64 {
        self.revision = self.revision.wrapping_add(1);
        #[cfg(target_os = "macos")]
        self.windows.clear();
        self.revision
    }
}

struct SnapshotChoice {
    thread: String,
    id: String,
    bytes: Vec<u8>,
}

impl WindowConversation {
    pub(crate) fn guard(&self, thread: &str) -> Result<std::sync::MutexGuard<'_, Option<String>>, String> {
        let current = self.0.lock().map_err(|_| "窗口会话状态不可用")?;
        if current.as_deref() == Some(thread) {
            Ok(current)
        } else {
            Err("窗口当前会话已变化，请重新查看请求".into())
        }
    }

    pub(crate) fn require(&self, thread: &str) -> Result<(), String> { self.guard(thread).map(drop) }

    fn guard_composer(&self, thread: &str) -> Result<std::sync::MutexGuard<'_, Option<String>>, String> {
        let current = self.0.lock().map_err(|_| "窗口会话状态不可用")?;
        if current.as_deref() == (!thread.is_empty()).then_some(thread) { Ok(current) }
        else { Err("窗口当前会话已变化，请重新选择".into()) }
    }
}

#[test]
fn workspace_environment_removal_requires_the_selected_native_session() {
    let state = WindowConversation::default();
    let current = "00000000-0000-4000-8000-000000000001";
    let other = "00000000-0000-4000-8000-000000000002";
    assert!(state.require(current).is_err());
    *state.0.lock().unwrap() = Some(current.into());
    assert!(state.require(current).is_ok());
    assert!(state.require(other).is_err());
    *state.0.lock().unwrap() = Some(other.into());
    assert!(state.require(current).is_err());
}

#[tauri::command]
pub(crate) async fn workbench_select_conversation(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    snapshots: State<'_, WindowSnapshot>,
    thread_id: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    if !thread_id.is_empty() && !crate::conversations::is_thread_id(&thread_id) {
        return Err("会话编号无效".into());
    }
    let current = current.inner().clone();
    let snapshots = snapshots.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut selected = current.0.lock().map_err(|_| "窗口会话状态不可用")?;
        if selected.as_deref() != (!thread_id.is_empty()).then_some(thread_id.as_str()) {
            snapshots.0.lock().map_err(|_| "快照状态不可用")?.take();
            snapshots.1.lock().map_err(|_| "快照状态不可用")?.clear();
        }
        *selected = (!thread_id.is_empty()).then_some(thread_id);
        Ok(())
    }).await.map_err(|_| "窗口会话状态不可用")?
}

#[tauri::command]
pub(crate) async fn workbench_open_conversation_link(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    thread_id: String,
    href: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let url = external_http_url(&href)?;
    let current = current.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _selected = current.guard(&thread_id)?;
        crate::account::open_in_browser(&url)
    }).await.map_err(|_| "浏览器未能打开链接")?
}

#[tauri::command]
pub(crate) async fn workbench_open_external_link(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    href: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let url = external_http_url(&href)?;
    tauri::async_runtime::spawn_blocking(move || crate::account::open_in_browser(&url))
        .await.map_err(|_| "浏览器未能打开链接")?
}

fn external_http_url(href: &str) -> Result<Url, String> {
    if href.len() > 8192 || href.chars().any(|ch| ch.is_control() || ch == '\\') {
        return Err("链接地址无效".into());
    }
    Url::parse(href).ok().filter(|url| matches!(url.scheme(), "http" | "https") &&
        url.has_host() && url.username().is_empty() && url.password().is_none())
        .ok_or_else(|| "链接须为有效的 HTTP 或 HTTPS 地址".into())
}

#[cfg(test)]
#[test]
fn desktop_links_keep_native_http_scheme_and_credential_checks() {
    assert!(external_http_url("https://example.com/old-entry").is_ok());
    assert!(external_http_url("http://127.0.0.1:12345/preview").is_ok());
    for target in ["file:///tmp/example", "https://user@example.com/", "javascript:alert(1)"] {
        assert!(external_http_url(target).is_err());
    }
}

#[tauri::command]
pub(crate) async fn workbench_open_research_source(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    job: String,
    href: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    if href.len() > 8192 {
        return Err("来源链接过长".into());
    }
    let read = host.lock().map_err(|_| "工作台服务暂不可用")?.as_ref()
        .ok_or("工作台服务已停止")?.prepare_research_source(project, job, href);
    tauri::async_runtime::spawn_blocking(move || crate::account::open_in_browser(&read()?))
        .await.map_err(|_| "浏览器未能打开来源链接")?
}

#[tauri::command]
pub(crate) async fn workbench_copy_research_text(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    selection: crate::backend::ResearchCopy,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let read = host.lock().map_err(|_| "工作台服务暂不可用")?.as_ref()
        .ok_or("工作台服务已停止")?.prepare_research_copy(selection);
    tauri::async_runtime::spawn_blocking(move || {
        let text = read()?;
        clipboard::validate(&text)?;
        #[cfg(target_os = "macos")]
        return clipboard::copy(&text);
        #[cfg(windows)]
        {
            let window = window.hwnd().map_err(|_| "当前工作台窗口不可用")?;
            return clipboard::copy(window.0, &text);
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        Err("当前平台不支持系统剪贴板".into())
    }).await.map_err(|_| "内容雷达复制未完成")?
}

#[tauri::command]
pub(crate) async fn workbench_copy_reply(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    thread_id: String,
    text: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    clipboard::validate(&text)?;
    let current = current.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let window = window.hwnd().map_err(|_| "当前工作台窗口不可用")?;
        let _selected = current.guard(&thread_id)?;
        #[cfg(target_os = "macos")]
        return clipboard::copy(&text);
        #[cfg(windows)]
        return clipboard::copy(window.0, &text);
        #[cfg(not(any(target_os = "macos", windows)))]
        Err("当前平台不支持系统剪贴板".into())
    }).await.map_err(|_| "复制回复未完成")?
}

#[derive(Default)]
pub(crate) struct DocumentRuns(Mutex<HashMap<Uuid, Arc<StopToken>>>);

struct DocumentRun<'a> {
    owner: &'a DocumentRuns,
    id: Uuid,
    stop: Arc<StopToken>,
}

impl DocumentRuns {
    fn begin(&self, id: Option<&str>) -> Result<DocumentRun<'_>, String> {
        let id = id.map(run_id).transpose()?.unwrap_or_else(Uuid::new_v4);
        let mut active = self.0.lock().map_err(|_| "资料任务暂不可用")?;
        let Entry::Vacant(entry) = active.entry(id) else {
            return Err("此资料任务已经启动".into());
        };
        let stop = Arc::new(StopToken::default());
        entry.insert(Arc::clone(&stop));
        Ok(DocumentRun { owner: self, id, stop })
    }

    fn stop(&self, id: Uuid) -> Result<bool, String> {
        let active = self.0.lock().map_err(|_| "资料任务暂不可用")?;
        let Some(stop) = active.get(&id) else {
            return Ok(false);
        };
        Ok(stop.request_stop())
    }
}

impl Drop for DocumentRun<'_> {
    fn drop(&mut self) {
        self.stop.request_stop();
        if let Ok(mut active) = self.owner.0.lock() {
            active.remove(&self.id);
        }
    }
}

fn run_id(value: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value)
        .ok()
        .filter(|id| id.to_string() == value)
        .ok_or_else(|| "资料任务编号无效".into())
}

#[cfg(test)]
#[test]
fn document_stop_only_signals_the_named_active_run() {
    let runs = DocumentRuns::default();
    let first = runs.begin(None).unwrap();
    let second = runs.begin(None).unwrap();
    let id = first.id;
    assert!(runs.begin(Some(&id.to_string())).is_err());
    assert!(runs.stop(id).unwrap());
    assert!(first.stop.is_requested());
    assert!(!second.stop.is_requested());
    assert_eq!(first.stop.commit().unwrap_err(), crate::backend::document_export::CANCELLED);
    second.stop.commit().unwrap();
    assert!(!runs.stop(second.id).unwrap());
    drop(first);
    assert!(!runs.stop(id).unwrap());
}

#[tauri::command]
pub async fn workbench_open_mcp_verification(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    thread_id: String,
    request_id: String,
    connection_nonce: String,
) -> Result<bool, String> {
    verify_origin(&window, &origin)?;
    current.require(&thread_id)?;
    let prepare = host.lock().map_err(|_| "工作台服务暂不可用")?.as_ref().ok_or("工作台服务已停止")?
        .prepare_mcp_verification(thread_id.clone(), request_id, connection_nonce);
    let plan = tauri::async_runtime::spawn_blocking(prepare).await.map_err(|_| "验证请求暂不可读取")??;
    let decision = rfd::AsyncMessageDialog::new().set_parent(&window)
        .set_title("打开工具的验证页面").set_description(plan.description())
        .set_buttons(rfd::MessageButtons::OkCancel).show().await;
    if decision != rfd::MessageDialogResult::Ok { return Ok(false); }
    current.require(&thread_id)?;
    let open = host.lock().map_err(|_| "工作台服务暂不可用")?.as_ref().ok_or("工作台服务已停止")?
        .open_mcp_verification(plan, current.inner().clone());
    tauri::async_runtime::spawn_blocking(open).await.map_err(|_| "浏览器打开结果待核对")??;
    Ok(true)
}

#[tauri::command]
pub async fn workbench_reveal_history_file(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    item: String,
    name: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    #[cfg(target_os = "macos")]
    {
        if !crate::conversations::is_thread_id(&project) || item.is_empty() || item.len() > 1024 ||
            name.is_empty() || name.len() > 1024 || name.contains(['/', '\\']) ||
            name.chars().any(char::is_control) || item.chars().any(char::is_control) {
            return Err("成品编号或文件名无效".into());
        }
        let reveal = host.lock().map_err(|_| "工作台服务暂不可用")?
            .as_ref().ok_or("工作台服务已停止")?.reveal_history_file(project, item, name);
        tauri::async_runtime::spawn_blocking(reveal).await.map_err(|_| "访达定位结果未确认")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (host, project, item, name);
        Err("当前平台暂不支持定位成品文件".into())
    }
}

#[tauri::command]
pub async fn workbench_open_workspace_directory(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    cwd: String,
    target: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let launch = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.open_workspace_directory(cwd, target);
    tauri::async_runtime::spawn_blocking(launch).await.map_err(|_| "工作目录暂未打开")?
}

#[tauri::command]
pub async fn workbench_workspace_git_action(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    input: Value,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    if input["action"] == "removeWorktree" {
        current.require(input["threadId"].as_str().ok_or("无法确认窗口当前会话")?)?;
    }
    let prepare = host.lock().map_err(|_|"工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.prepare_workspace_git(input);
    let (plan, owner) = tauri::async_runtime::spawn_blocking(prepare).await
        .map_err(|_|"Git 操作详情暂不可读取")??;
    let decision = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("确认 Git 工作目录操作")
        .set_description(plan.description())
        .set_buttons(rfd::MessageButtons::YesNo)
        .show().await;
    if decision != rfd::MessageDialogResult::Yes { return Ok(None); }
    if let Some(detail) = plan.removal_detail() {
        let decision = rfd::AsyncMessageDialog::new()
            .set_parent(&window)
            .set_title("再次确认移除工作树")
            .set_description(detail)
            .set_buttons(rfd::MessageButtons::YesNo)
            .show().await;
        if decision != rfd::MessageDialogResult::Yes { return Ok(None); }
    }
    if let Some(thread) = owner.as_deref() {
        current.require(thread)?;
    }
    let apply = host.lock().map_err(|_|"工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.apply_workspace_git(plan, owner);
    tauri::async_runtime::spawn_blocking(apply).await.map_err(|_|"Git 操作未确认，请刷新状态")?.map(Some)
}

#[tauri::command]
pub async fn workbench_configure_wechat_receiver(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    enabled: bool,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    if !cfg!(target_os = "macos") {
        return Err("微信系统分享接收适用于 macOS".into());
    }
    if enabled {
        let decision = rfd::AsyncMessageDialog::new()
            .set_parent(&window)
            .set_title("开启微信聊天接收")
            .set_description("之后主动从微信分享的聊天文件将保存到工作台接收目录。分析功能接入后，这些文件会交给内置 Codex 分析，并使用相应额度。")
            .set_buttons(rfd::MessageButtons::YesNo)
            .show()
            .await;
        if decision != rfd::MessageDialogResult::Yes {
            return Ok(None);
        }
    }
    let action = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.wechat_receiver_action(enabled);
    tauri::async_runtime::spawn_blocking(action).await
        .map_err(|_| "微信接收设置未保存")?.map(Some)
}

#[tauri::command]
pub async fn workbench_restore_github_backup(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    id: String,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    let (description, submit) = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.github_restore_action(id)?;
    let decision = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("确认恢复到新项目")
        .set_description(description)
        .set_buttons(rfd::MessageButtons::YesNo)
        .show()
        .await;
    if decision != rfd::MessageDialogResult::Yes {
        return Ok(None);
    }
    submit.await.map(Some)
}

#[tauri::command]
pub async fn workbench_confirm_github_backup(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    id: String,
    confirmation: String,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    let (description, submit) = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.github_backup_action(id, confirmation)?;
    let decision = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("确认上传项目备份")
        .set_description(description)
        .set_buttons(rfd::MessageButtons::YesNo)
        .show()
        .await;
    if decision != rfd::MessageDialogResult::Yes {
        return Ok(None);
    }
    submit.await.map(Some)
}

#[tauri::command]
pub async fn workbench_stop_document_run(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    runs: State<'_, DocumentRuns>,
    run_id: String,
) -> Result<bool, String> {
    verify_origin(&window, &origin)?;
    runs.stop(self::run_id(&run_id)?)
}

#[tauri::command]
pub async fn workbench_product_settings(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    action: crate::backend::ProductSettingsAction,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) { return Err("商品工作区编号无效".into()); }
    let run = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.product_settings_action(project, action);
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "商品设置操作未完成")?
}

#[tauri::command]
pub async fn workbench_bitbrowser_settings(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    action: crate::backend::BitBrowserSettingsAction,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) {
        return Err("发布工作区编号无效".into());
    }
    let run = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.bitbrowser_settings_action(project, action);
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "比特浏览器连接操作未完成")?
}

#[tauri::command]
pub async fn workbench_yixiaoer_settings(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    action: crate::backend::YixiaoerSettingsAction,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) { return Err("发布工作区编号无效".into()); }
    let run = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.yixiaoer_settings_action(project, action);
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "蚁小二连接操作未完成")?
}

#[tauri::command]
pub async fn workbench_feishu_settings(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    action: crate::backend::FeishuSettingsAction,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) {
        return Err("发布工作区编号无效".into());
    }
    let run = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.feishu_settings_action(project, action);
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "飞书连接操作未完成")?
}

#[tauri::command]
pub async fn workbench_codex_login(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    cancel: bool,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let action = host
        .lock()
        .map_err(|_| "工作台服务暂不可用")?
        .as_ref()
        .ok_or("工作台服务已停止")?
        .codex_login_action(cancel);
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| "登录请求未完成")?
}

fn rongjing_output_dialog(
    window: &WebviewWindow,
    host: &Mutex<Option<crate::backend::Server>>,
    slot: RongjingOutputSlot,
    title: &str,
) -> Result<rfd::AsyncFileDialog, String> {
    let previous = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .rongjing_output_directory(slot)?;
    let dialog = rfd::AsyncFileDialog::new().set_title(title).set_parent(window);
    Ok(match previous.filter(|path| path.is_dir()) {
        Some(directory) => dialog.set_directory(directory),
        None => dialog,
    })
}

fn remember_rongjing_output(
    host: &Mutex<Option<crate::backend::Server>>,
    slot: RongjingOutputSlot,
    path: &std::path::Path,
) -> Result<(), String> {
    host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .remember_rongjing_output_directory(slot, path)
}

#[tauri::command]
pub async fn workbench_pick_rongjing_batch_output(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<Option<std::path::PathBuf>, String> {
    verify_origin(&window, &origin)?;
    let Some(folder) = rongjing_output_dialog(&window, &host, RongjingOutputSlot::Batch, "选择导出文件夹")?
        .pick_folder().await else { return Ok(None); };
    verify_origin(&window, &origin)?;
    let select = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_batch_output_picker();
    let path = folder.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || select(path)).await
        .map_err(|_| "未能登记导出文件夹")?.map(Some)
}

#[tauri::command]
pub async fn workbench_rongjing_batch_output(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<Option<std::path::PathBuf>, String> {
    verify_origin(&window, &origin)?;
    let read = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_batch_output_reader();
    tauri::async_runtime::spawn_blocking(read).await.map_err(|_| "导出文件夹无法读取")?
}

#[tauri::command]
pub async fn workbench_start_rongjing_batch(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    input: Value,
    directory: std::path::PathBuf,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    let start = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_batch_starter();
    tauri::async_runtime::spawn_blocking(move || start(project, input, directory)).await
        .map_err(|_| "批量合成未能启动")?
}

#[tauri::command]
pub async fn workbench_export_rongjing(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    job: String,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) || !crate::conversations::is_thread_id(&job) {
        return Err("融景任务编号无效".into());
    }
    let slot = RongjingOutputSlot::Batch;
    let folder = rongjing_output_dialog(&window, &host, slot, "选择融景成品保存目录")?
        .pick_folder().await;
    let Some(folder) = folder else {
        return Ok(None);
    };
    verify_origin(&window, &origin)?;
    remember_rongjing_output(&host, slot, folder.path())?;
    let export = host
        .lock()
        .map_err(|_| "工作台服务暂不可用")?
        .as_ref()
        .ok_or("工作台服务已停止")?
        .rongjing_exporter();
    let path = folder.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || export(&project, &job, &path))
        .await
        .map_err(|_| "成品导出未完成")?
        .map(Some)
}

#[tauri::command]
pub async fn workbench_export_document_pages(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    runs: State<'_, DocumentRuns>,
    format: String,
    folder: bool,
    max_pages: u32,
    converter: Option<String>,
    run_id: Option<String>,
) -> Result<Option<crate::backend::document_export::Export>, String> {
    use crate::backend::document_export::{export, folder_documents, select_documents, Converter, Export, Format};

    verify_origin(&window, &origin)?;
    let format = Format::from_selection(&format)?;
    let converter = Converter::from_selection(converter.as_deref(), format)?;
    if !(1..=500).contains(&max_pages) {
        return Err("每份资料请选择导出 1 至 500 页".into());
    }
    let run = runs.begin(run_id.as_deref())?;
    let dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    let sources = if folder {
        let Some(chosen) = dialog.set_title("选择资料文件夹（含子文件夹）").pick_folder().await else {
            return Ok(None);
        };
        let path = chosen.path().to_owned();
        tauri::async_runtime::spawn_blocking(move || folder_documents(&path, format))
            .await.map_err(|_| "未能读取资料文件夹")??
    } else {
        let Some(chosen) = dialog
            .set_title("选择资料文件")
            .add_filter("资料", format.extensions())
            .pick_files().await else {
                return Ok(None);
            };
        let paths = chosen.into_iter().map(|file| file.path().to_owned()).collect();
        tauri::async_runtime::spawn_blocking(move || select_documents(paths, format))
            .await.map_err(|_| "无法核对所选资料")??
    };
    if sources.is_empty() {
        return Err("所选位置没有该类型的资料".into());
    }
    if run.stop.is_requested() {
        return Ok(Some(Export::stopped()));
    }
    verify_origin(&window, &origin)?;
    let slot = RongjingOutputSlot::Office;
    let Some(output) = rongjing_output_dialog(&window, &host, slot, "选择页图保存目录")?
        .pick_folder().await else {
            return Ok(None);
        };
    verify_origin(&window, &origin)?;
    if run.stop.is_requested() {
        return Ok(Some(Export::stopped()));
    }
    remember_rongjing_output(&host, slot, output.path())?;
    let directory = output.path().to_owned();
    let stop = Arc::clone(&run.stop);
    tauri::async_runtime::spawn_blocking(move || export(sources, format, max_pages, &directory, converter, &stop))
        .await.map_err(|_| "资料导出未完成")?
        .map(Some)
}

#[tauri::command]
pub async fn workbench_import_rongjing_presentation(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    runs: State<'_, DocumentRuns>,
    project: String,
    run_id: Option<String>,
) -> Result<Option<Value>, String> {
    use crate::backend::document_export::{Format, CANCELLED};

    verify_origin(&window, &origin)?;
    if !crate::conversations::is_thread_id(&project) {
        return Err("拼图项目编号无效".into());
    }
    let task = runs.begin(run_id.as_deref())?;
    let run = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_presentation_importer(project)?;
    let Some(chosen) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("选择一份 PPT")
        .add_filter("PowerPoint", Format::PowerPoint.extensions())
        .pick_file().await else {
        return Ok(None);
    };
    verify_origin(&window, &origin)?;
    let path = chosen.path().to_owned();
    let stop = Arc::clone(&task.stop);
    match tauri::async_runtime::spawn_blocking(move || run(path, stop))
        .await.map_err(|_| "PPT 导入未完成")? {
        Err(error) if error == CANCELLED => Ok(Some(json!({"cancelled": true}))),
        result => result.map(Some),
    }
}

#[tauri::command]
pub async fn workbench_pick_directory(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
) -> Result<Option<String>, String> {
    verify_origin(&window, &origin)?;
    let folder = rfd::AsyncFileDialog::new()
        .set_title("选择项目目录")
        .set_parent(&window)
        .pick_folder()
        .await;
    folder
        .map(|folder| {
            let path = dunce::canonicalize(folder.path()).map_err(|_| "选择的文件夹不可用")?;
            path.into_os_string()
                .into_string()
                .map_err(|_| "选择的目录名称无法保存".into())
        })
        .transpose()
}

#[tauri::command]
pub async fn workbench_pick_knowledge_initialization_parent(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("选择新知识库父目录")
        .set_parent(&window)
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    verify_origin(&window, &origin)?;
    host.lock()
        .map_err(|_| "新知识库服务暂不可用")?
        .as_ref()
        .ok_or("工作台服务已停止")?
        .select_knowledge_initialization_parent(folder.path().to_owned())
        .map(Some)
}

#[tauri::command]
pub async fn workbench_pick_knowledge_sync_source(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("选择固定同步的规则来源项目")
        .set_parent(&window)
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    verify_origin(&window, &origin)?;
    let connect = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .connect_knowledge_sync_source(folder.path().to_owned());
    tauri::async_runtime::spawn_blocking(connect).await
        .map_err(|_| "规则来源登记未完成")?
        .map(Some)
}

#[tauri::command]
pub(crate) async fn workbench_confirm_collaboration(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    thread_id: String,
    input: Value,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    current.require(&thread_id)?;
    let read = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .collaboration_preview_for_window(thread_id.clone(), input.clone());
    let shown = match tauri::async_runtime::spawn_blocking(read).await.map_err(|_| "协作范围不可读取")? {
        Ok(preview) => preview,
        Err(message) => return Ok(Some(json!({"rejected":true,"error":message}))),
    };
    verify_origin(&window, &origin)?;
    current.require(&thread_id)?;
    let (title, detail) = collaboration_description(&shown)?;
    let mut dialog = rfd::AsyncMessageDialog::new().set_parent(&window)
        .set_title(title).set_description(detail);
    #[cfg(target_os = "macos")]
    {
        dialog = dialog.set_buttons(rfd::MessageButtons::OkCancelCustom("取消".into(), title.into()));
    }
    #[cfg(not(target_os = "macos"))]
    {
        dialog = dialog.set_buttons(rfd::MessageButtons::YesNo);
    }
    let decision = dialog.show().await;
    #[cfg(target_os = "macos")]
    let approved = matches!(decision, rfd::MessageDialogResult::Custom(ref label) if label == title);
    #[cfg(not(target_os = "macos"))]
    let approved = decision == rfd::MessageDialogResult::Yes;
    if !approved { return Ok(None); }
    verify_origin(&window, &origin)?;
    current.require(&thread_id)?;
    let apply = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .confirm_collaboration_from_window(thread_id.clone(), input, shown);
    let selected = current.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        selected.require(&thread_id)?;
        apply()
    }).await.map_err(|_| "协作确认结果待核对，请查看本次操作")?.map(Some)
}

fn collaboration_description(preview: &Value) -> Result<(&'static str, String), String> {
    let contract = &preview["contract"];
    let text = |field: &str| contract[field].as_str().ok_or("任务合同不完整");
    let list = |field: &str| -> Result<String, String> {
        let items = contract[field].as_array().ok_or("任务合同不完整")?.iter()
            .map(|item| item.as_str().ok_or("任务合同不完整"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(items.join("\n"))
    };
    let files = list("writableFiles")?;
    let mut detail = format!("{}\n\n目标：{}\n执行目录：{}\n\n材料\n{}\n\n可写文件\n{}\n\n完成条件\n{}\n\n结果位置\n{}",
        text("name")?, text("goal")?, preview["cwd"].as_str().ok_or("原项目目录无效")?,
        list("references")?, if files.is_empty() { "只读" } else { &files },
        list("completionCriteria")?, list("resultLocations")?);
    let title = match preview["action"].as_str() {
        Some("controller-handoff") => "确认移交主控",
        Some("executor-handoff") => "确认交给新会话继续",
        None | Some("create") => "确认创建并派发",
        _ => return Err("无法核对此协作操作".into()),
    };
    if let Some(handoff) = preview["handoff"].as_object() {
        let summary = handoff.get("summary").and_then(Value::as_str).ok_or("接续说明不完整")?;
        let next = handoff.get("nextStep").and_then(Value::as_str).ok_or("接续说明不完整")?;
        let thread = handoff.get("sourceThreadId").and_then(Value::as_str).ok_or("原接续会话不可核对")?;
        let turn = handoff.get("sourceTurnId").and_then(Value::as_str).ok_or("原接续回合不可核对")?;
        let pending = handoff.get("unresolvedOperations").and_then(Value::as_array).ok_or("接续说明不完整")?
            .iter().map(|item| item.as_str().ok_or("接续说明不完整")).collect::<Result<Vec<_>, _>>()?;
        detail.push_str(&format!("\n\n原会话 {thread}\n原回合 {turn}\n\n接续现场\n{summary}\n\n下一步\n{next}\n\n待核对的原操作\n{}", pending.join("\n")));
    }
    Ok((title, detail))
}

#[tauri::command]
pub async fn workbench_register_knowledge(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<bool, String> {
    verify_origin(&window, &origin)?;
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("选择知识库根目录")
        .set_parent(&window)
        .pick_folder().await else { return Ok(false); };
    let chosen = folder.path().to_owned();
    let root = tauri::async_runtime::spawn_blocking(move || crate::workspace::knowledge::SelectedRoot::new(chosen))
        .await.map_err(|_| "知识库根目录不可读取")??;
    verify_origin(&window, &origin)?;
    let Some(folders) = rfd::AsyncFileDialog::new()
        .set_title("选择只读目录，选库根表示读取整个知识库")
        .set_directory(root.path())
        .set_parent(&window)
        .pick_folders().await else { return Ok(false); };
    verify_origin(&window, &origin)?;
    let paths = folders.into_iter().map(|folder| folder.path().to_owned()).collect();
    let register = host.lock().map_err(|_| "知识库服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.knowledge_registrar();
    tauri::async_runtime::spawn_blocking(move || register(root, paths))
        .await.map_err(|_| "知识库登记未完成")??;
    Ok(true)
}

#[tauri::command]
pub async fn workbench_pick_mobile_note(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    directory:bool,
)->Result<Option<Value>,String>{
    verify_origin(&window,&origin)?;
    if !cfg!(target_os="macos"){return Err("抖音草稿适用于 macOS。".into());}
    if !crate::conversations::is_thread_id(&project){return Err("原手机工作区编号无效".into());}
    let picker=rfd::AsyncFileDialog::new().set_parent(&window);
    let selected=if directory{
        picker.set_title("选择从 0 编号的独立抖音套图目录").pick_folder().await.map(|folder|vec![folder])
    }else{
        picker.set_title("选择抖音草稿图片").add_filter("图片",&["png","jpg","jpeg"]).pick_files().await
    };
    let Some(files)=selected else{return Ok(None);};
    verify_origin(&window,&origin)?;
    let paths=files.iter().map(|file|file.path().to_owned()).collect();
    let run=host.lock().map_err(|_|"工作台服务暂不可用")?.as_ref()
        .ok_or("工作台服务已停止")?.accept_mobile_note(project,paths,directory);
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_|"抖音草稿素材登记失败")?.map(Some)
}

#[tauri::command]
pub(crate) async fn workbench_save_sketch(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    images: State<'_, crate::conversations::preview::SelectedImages>,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    #[cfg(target_os = "macos")]
    {
        let thread = request.headers().get("x-workbench-thread").and_then(|value| value.to_str().ok())
            .filter(|thread| thread.is_empty() || crate::conversations::is_thread_id(thread)).ok_or("附件会话编号无效")?.to_owned();
        drop(current.guard_composer(&thread)?);
        let draft_owner = request.headers().get("x-workbench-draft-owner").and_then(|value| value.to_str().ok())
            .and_then(|value| percent_encoding::percent_decode_str(value).decode_utf8().ok()).map(|value| value.into_owned());
        let bytes = clipboard_attachment_bytes(request.body())?;
        if crate::conversations::preview::image_mime(&bytes) != Some("image/png") {
            return Err("请选择有效的 PNG 草图".into());
        }
        let Some(path) = choose_conversation_image_path(&window, "草图.png").await else { return Ok(None); };
        verify_origin(&window, &origin)?;
        let current = current.inner().clone();
        let images = images.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _selected = current.guard_composer(&thread)?;
            crate::conversations::snapshot::save(&path, &bytes, &thread, draft_owner.as_deref(), &images)
                .map(Some).map_err(|error| error.to_string())
        }).await.map_err(|_| "草图未保存")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (current, images, request);
        Err("当前平台暂不支持保存草图附件".into())
    }
}

#[cfg(target_os = "macos")]
async fn choose_conversation_image_path(window: &WebviewWindow, name: &str) -> Option<std::path::PathBuf> {
    rfd::AsyncFileDialog::new().set_parent(window)
        .set_title("保存图片并附加到会话").set_file_name(name)
        .add_filter("PNG 图片", &["png"]).save_file().await
        .map(|file| file.path().to_owned())
}

#[tauri::command]
pub(crate) async fn workbench_list_snapshot_windows(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    snapshots: State<'_, WindowSnapshot>,
    thread: String,
) -> Result<Vec<Value>, String> {
    verify_origin(&window, &origin)?;
    #[cfg(target_os = "macos")]
    {
        let revision = {
            let _selected = current.guard_composer(&thread)?;
            snapshots.0.lock().map_err(|_| "快照状态不可用")?.take();
            snapshots.1.lock().map_err(|_| "快照状态不可用")?.clear()
        };
        let choice = rfd::AsyncMessageDialog::new().set_parent(&window)
            .set_title("附加应用窗口快照")
            .set_description("允许工作台读取应用窗口列表和窗口预览，以选择一张快照？\n仅保存你选择的窗口图片，不持续录屏。图片在你发送消息后才提供给 AI。系统可能要求屏幕录制权限。")
            .set_buttons(rfd::MessageButtons::OkCancelCustom("允许本次选择".into(), "取消".into()))
            .show().await;
        if !matches!(choice, rfd::MessageDialogResult::Custom(ref label) if label == "允许本次选择") {
            return Ok(Vec::new());
        }
        verify_origin(&window, &origin)?;
        {
            let _selected = current.guard_composer(&thread)?;
            if snapshots.1.lock().map_err(|_| "快照状态不可用")?.revision != revision {
                return Ok(Vec::new());
            }
        }
        let windows = tauri::async_runtime::spawn_blocking(|| {
            crate::conversations::snapshot::windows().map_err(|error| error.to_string())
        }).await.map_err(|_| "无法读取应用窗口列表")??;
        verify_origin(&window, &origin)?;
        let _selected = current.guard_composer(&thread)?;
        let mut listing = snapshots.1.lock().map_err(|_| "快照状态不可用")?;
        if listing.revision != revision { return Ok(Vec::new()); }
        let expires = std::time::Instant::now() + std::time::Duration::from_secs(120);
        Ok(windows.into_iter().map(|window| {
            let token = Uuid::new_v4().to_string();
            let item = json!({"token":token,"name":window.name});
            listing.windows.insert(token, (expires, window));
            item
        }).collect())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (current, snapshots, thread);
        Err("当前平台的应用快照暂不可用".into())
    }
}

#[tauri::command]
pub(crate) fn workbench_cancel_snapshot_selection(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    snapshots: State<'_, WindowSnapshot>,
    thread: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let _selected = current.guard_composer(&thread)?;
    snapshots.0.lock().map_err(|_| "快照状态不可用")?.take();
    snapshots.1.lock().map_err(|_| "快照状态不可用")?.clear();
    Ok(())
}

#[tauri::command]
pub(crate) async fn workbench_capture_snapshot(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    snapshots: State<'_, WindowSnapshot>,
    thread: String,
    token: Option<String>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    #[cfg(target_os = "macos")]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let (revision, choice) = {
            let _selected = current.guard_composer(&thread)?;
            let mut listing = snapshots.1.lock().map_err(|_| "快照状态不可用")?;
            let choice = if let Some(token) = token {
                let (_, window) = listing.windows.remove(&token)
                    .filter(|(expires, _)| *expires > std::time::Instant::now())
                    .ok_or("窗口选择已过期，请重新选择")?;
                Some(window)
            } else if !thread.is_empty() {
                None // The Rust/WASM window still uses the macOS native window picker.
            } else {
                return Err("请选择要读取的应用窗口".into());
            };
            (listing.clear(), choice)
        };
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            crate::conversations::snapshot::capture(choice).map_err(|error| error.to_string())
        }).await.map_err(|_| "应用快照未完成")??;
        let Some(bytes) = bytes else { return Ok(None); };
        verify_origin(&window, &origin)?;
        let _selected = current.guard_composer(&thread)?;
        if snapshots.1.lock().map_err(|_| "快照状态不可用")?.revision != revision {
            return Err("快照选择已取消，请重新选择".into());
        }
        let id = Uuid::new_v4().to_string();
        let preview = json!({"id": id, "png": STANDARD.encode(&bytes)});
        *snapshots.0.lock().map_err(|_| "快照状态不可用")? = Some(SnapshotChoice { thread, id, bytes });
        Ok(Some(preview))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (current, snapshots, thread, token);
        Err("当前平台的应用快照暂不可用".into())
    }
}

#[tauri::command]
pub(crate) async fn workbench_save_snapshot(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    images: State<'_, crate::conversations::preview::SelectedImages>,
    snapshots: State<'_, WindowSnapshot>,
    thread: String,
    id: String,
    discard: bool,
    draft_owner: Option<String>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    #[cfg(target_os = "macos")]
    {
        {
            let _selected = current.guard_composer(&thread)?;
            let mut pending = snapshots.0.lock().map_err(|_| "快照状态不可用")?;
            if pending.as_ref().is_none_or(|choice| choice.id != id || choice.thread != thread) {
                return Err("应用快照已失效，请重新选择窗口".into());
            }
            if discard {
                pending.take();
                return Ok(None);
            }
        }
        let Some(path) = choose_conversation_image_path(&window, "应用快照.png").await else { return Ok(None); };
        verify_origin(&window, &origin)?;
        let current = current.inner().clone();
        let snapshots = snapshots.inner().clone();
        let images = images.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _selected = current.guard_composer(&thread)?;
            let mut pending = snapshots.0.lock().map_err(|_| "快照状态不可用")?;
            let choice = pending.as_ref().filter(|choice| choice.id == id && choice.thread == thread)
                .ok_or("应用快照已失效，请重新选择窗口")?;
            let attachment = crate::conversations::snapshot::save(&path, &choice.bytes, &thread, draft_owner.as_deref(), &images)
                .map_err(|error| error.to_string())?;
            pending.take();
            Ok(Some(attachment))
        }).await.map_err(|_| "快照未保存")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (images, current, snapshots, thread, id, discard, draft_owner);
        Err("当前平台的应用快照暂不可用".into())
    }
}

#[tauri::command]
pub async fn workbench_import_clipboard_attachment(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    current: State<'_, WindowConversation>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    let header = |key| request.headers().get(key).and_then(|value| value.to_str().ok());
    let thread = header("x-workbench-thread").filter(|thread| thread.is_empty() || crate::conversations::is_thread_id(thread))
        .ok_or("附件会话编号无效")?.to_owned();
    let name = header("x-workbench-attachment-name").filter(|name| name.len() <= 2160)
        .ok_or("附件文件名无效")?;
    let name = percent_encoding::percent_decode_str(name).decode_utf8().map_err(|_| "附件文件名无效")?.into_owned();
    let mime = header("x-workbench-attachment-type").unwrap_or_default().to_owned();
    let bytes = clipboard_attachment_bytes(request.body())?;
    let prepare = host.lock().map_err(|_| "工作台服务暂不可用")?.as_ref().ok_or("工作台服务已停止")?
        .prepare_clipboard_attachment(thread.clone(), name, mime, bytes);
    let current = current.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let selected = current.0.lock().map_err(|_| "窗口会话状态不可用")?;
        if selected.as_deref() != (!thread.is_empty()).then_some(thread.as_str()) {
            return Err("窗口当前会话已变化，请重新粘贴".into());
        }
        prepare()
    }).await.map_err(|_| "剪贴板附件未保存")?
}

fn clipboard_attachment_bytes(body: &tauri::ipc::InvokeBody) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tauri::ipc::InvokeBody;
    let maximum = crate::conversations::clipboard_file::MAX_BYTES;
    let too_large = "剪贴板文件为空或超过 25 MiB";
    let bytes = match body {
        InvokeBody::Raw(bytes) if (1..=maximum).contains(&bytes.len()) => bytes.clone(),
        InvokeBody::Raw(_) => return Err(too_large.into()),
        InvokeBody::Json(input) => {
            let encoded = input.as_object().filter(|object| object.len() == 1)
                .and_then(|object| object.get("base64")).and_then(Value::as_str)
                .ok_or("剪贴板附件格式无效")?;
            if !(1..=maximum.div_ceil(3) * 4).contains(&encoded.len()) { return Err(too_large.into()); }
            STANDARD.decode(encoded).map_err(|_| "剪贴板附件格式无效")?
        }
    };
    if (1..=maximum).contains(&bytes.len()) { Ok(bytes) } else { Err(too_large.into()) }
}

#[test]
fn clipboard_accepts_raw_and_bounded_webkit_ipc_data() {
    use tauri::ipc::InvokeBody;
    assert_eq!(clipboard_attachment_bytes(&InvokeBody::Raw(vec![1, 2, 3])).unwrap(), [1, 2, 3]);
    assert_eq!(clipboard_attachment_bytes(&InvokeBody::Json(json!({"base64":"AQID"}))).unwrap(), [1, 2, 3]);
    assert!(clipboard_attachment_bytes(&InvokeBody::Json(json!({"base64":"AQ!D"}))).is_err());
    assert!(clipboard_attachment_bytes(&InvokeBody::Json(json!({"base64":"AQID","path":"/tmp"}))).is_err());
}

#[tauri::command]
pub async fn workbench_pick_attachments(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    kind: String,
    thread: String,
    draft_owner: Option<String>,
    images: State<'_, crate::conversations::preview::SelectedImages>,
) -> Result<Vec<Value>, String> {
    verify_origin(&window, &origin)?;
    if !thread.is_empty() && !crate::conversations::is_thread_id(&thread) {
        return Err("附件会话编号无效".into());
    }
    let dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    let chosen = match kind.as_str() {
        "image" => {
            dialog
                .set_title("选择图片附件")
                .add_filter("图片", &["png", "jpg", "jpeg", "webp", "gif"])
                .pick_files()
                .await
        }
        "file" => dialog.set_title("选择文件附件").pick_files().await,
        "folder" => dialog.set_title("选择目录附件").pick_folders().await,
        _ => return Err("附件类型无效".into()),
    }
    .unwrap_or_default();
    let mut attachments =
        Vec::with_capacity(chosen.len().min(crate::conversations::attachments::LIMIT));
    if chosen.len() > crate::conversations::attachments::LIMIT {
        return Err("附件数量超过 16 项".into());
    }
    for file in chosen {
        let path = file.path().to_str().ok_or("附件路径无法保存")?;
        attachments.push(json!({"path":path,"name":file.file_name(),"type":if kind=="image" { "localImage" } else { "mention" }}));
    }
    let canonical = crate::conversations::attachments::request_items(&attachments)?;
    for (attachment, resolved) in attachments.iter_mut().zip(canonical) {
        attachment["path"] = resolved["path"].clone();
    }
    if kind == "image" || kind == "file" {
        let images = images.inner().clone();
        attachments = tauri::async_runtime::spawn_blocking(move || {
            for attachment in &mut attachments {
                if let Some(path) = attachment["path"].as_str() {
                    let path = std::path::Path::new(path);
                    let is_image = path.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| {
                        matches!(extension.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
                    });
                    if !is_image { continue; }
                    if let Ok(token) = images.issue_for_composer(&thread, draft_owner.as_deref(), path) {
                        attachment["previewToken"] = token.to_string().into();
                    }
                }
            }
            attachments
        })
        .await
        .map_err(|_| "图片预览准备失败")?;
    }
    Ok(attachments)
}

fn verify_origin(window: &WebviewWindow, origin: &TrustedOrigin) -> Result<(), String> {
    let observed = window.url().map_err(|_| "无法确认工作台窗口来源")?;
    if window.label() != "workbench" || observed.origin() != origin.0.origin() {
        return Err("当前窗口不能访问文件选择器".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn workbench_computer_use_status(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    let action = {
        let guard = host.lock().map_err(|_| "服务状态不可用")?;
        let server = guard.as_ref().ok_or("工作台服务未就绪")?;
        server.computer_use_status_action()
    };
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| "无法读取电脑操作状态")?
}

#[tauri::command]
pub async fn workbench_computer_use_set_enabled(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    enabled: bool,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    let action = {
        let guard = host.lock().map_err(|_| "服务状态不可用")?;
        let server = guard.as_ref().ok_or("工作台服务未就绪")?;
        server.computer_use_set_enabled_action(enabled)
    };
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| "无法更新电脑操作开关")?
}

#[tauri::command]
pub async fn workbench_computer_use_open_permissions(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    kind: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    tauri::async_runtime::spawn_blocking(move || crate::backend::computer_use::open_permissions(&kind))
        .await
        .map_err(|_| "无法打开权限设置")?
}

#[tauri::command]
pub async fn workbench_path_exists(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    target: String,
    directory: Option<bool>,
) -> Result<bool, String> {
    verify_origin(&window, &origin)?;
    let path = std::path::PathBuf::from(target);
    if !path.is_absolute() {
        return Ok(false);
    }
    tauri::async_runtime::spawn_blocking(move || match std::fs::metadata(&path) {
        Ok(meta) => directory != Some(true) || meta.is_dir(),
        Err(_) => false,
    })
    .await
    .map_err(|_| "无法检查路径状态".to_owned())
}

#[tauri::command]
pub async fn workbench_select_input(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    mode: String,
    title: Option<String>,
    default_path: Option<String>,
    accept: Option<String>,
    multiple: Option<bool>,
    max_bytes: Option<u64>,
    rongjing_scope: Option<String>,
) -> Result<Option<Value>, String> {
    verify_origin(&window, &origin)?;
    if mode != "files" && mode != "directory" {
        return Err("选择类型无效".into());
    }
    let slot = match rongjing_scope.as_deref() {
        None | Some("") => None,
        Some("batch-input") => Some(RongjingOutputSlot::BatchInput),
        Some("office-input") => Some(RongjingOutputSlot::OfficeInput),
        Some(_) => return Err("导入路径类型无效".into()),
    };
    let remembered = if let Some(slot) = slot {
        let guard = host.lock().map_err(|_| "服务状态不可用")?;
        guard
            .as_ref()
            .and_then(|server| server.rongjing_output_directory(slot).ok())
            .flatten()
            .filter(|dir| dir.is_dir())
    } else {
        None
    };
    let fallback_dir = default_path
        .as_deref()
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir());
    let start_dir = remembered.or(fallback_dir);

    let max_limit = max_bytes
        .filter(|&n| n > 0)
        .map(|n| n.min(512 * 1024 * 1024))
        .unwrap_or(20 * 1024 * 1024);
    let dialog_title = title
        .filter(|t| !t.is_empty() && t.chars().count() <= 40)
        .unwrap_or_else(|| if mode == "directory" { "选择文件夹".into() } else { "选择文件".into() });

    let mut extensions: Vec<String> = accept
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(|part| part.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|part| !part.is_empty() && part.len() <= 8 && part.chars().all(|c| c.is_ascii_alphanumeric()))
        .collect();
    extensions.sort();
    extensions.dedup();

    let mut dialog = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title(&dialog_title);
    if let Some(dir) = start_dir {
        dialog = dialog.set_directory(dir);
    }
    if mode == "files" && !extensions.is_empty() {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter("文件", &refs);
    }

    let selected: Vec<std::path::PathBuf> = if mode == "directory" {
        match dialog.pick_folder().await {
            Some(handle) => vec![handle.path().to_path_buf()],
            None => return Ok(None),
        }
    } else if multiple == Some(false) {
        match dialog.pick_file().await {
            Some(handle) => vec![handle.path().to_path_buf()],
            None => return Ok(None),
        }
    } else {
        match dialog.pick_files().await {
            Some(handles) if !handles.is_empty() => {
                handles.into_iter().map(|h| h.path().to_path_buf()).collect()
            }
            _ => return Ok(None),
        }
    };

    let mode_clone = mode.clone();
    let office_scope = matches!(slot, Some(RongjingOutputSlot::OfficeInput));
    let (directory, files) = tauri::async_runtime::spawn_blocking(move || -> Result<(std::path::PathBuf, Vec<Value>), String> {
        use base64::Engine as _;
        let is_image_ext = |ext: &str| matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "bmp" | "tif" | "tiff");
        let matches_ext = |path: &std::path::Path| -> bool {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .unwrap_or_default();
            if extensions.is_empty() {
                is_image_ext(&ext)
            } else {
                extensions.iter().any(|allowed| allowed == &ext)
            }
        };

        let mut listed: Vec<(String, String, std::path::PathBuf)> = Vec::new();
        if mode_clone == "directory" {
            let root = &selected[0];
            let root_name = root.file_name().and_then(|n| n.to_str()).unwrap_or("").to_owned();
            let walk = |dir: &std::path::Path, rel_prefix: &str, depth: usize, out: &mut Vec<(String, String, std::path::PathBuf)>| -> Result<(), String> {
                let mut entries: Vec<_> = std::fs::read_dir(dir)
                    .map_err(|_| "无法读取所选文件夹，请检查访问权限后重试。".to_owned())?
                    .filter_map(Result::ok)
                    .collect();
                entries.sort_by_key(|e| e.file_name());
                for entry in entries {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with('.') || name.starts_with("~$") {
                        continue;
                    }
                    let path = entry.path();
                    let Ok(ft) = entry.file_type() else { continue };
                    if ft.is_dir() && depth == 0 {
                        let Ok(sub_entries) = std::fs::read_dir(&path) else { continue };
                        let mut sub_list: Vec<_> = sub_entries.filter_map(Result::ok).collect();
                        sub_list.sort_by_key(|e| e.file_name());
                        for sub in sub_list {
                            let sub_name = sub.file_name().to_string_lossy().into_owned();
                            if sub_name.starts_with('.') || sub_name.starts_with("~$") {
                                continue;
                            }
                            let sub_path = sub.path();
                            if sub.file_type().is_ok_and(|t| t.is_file()) && matches_ext(&sub_path) {
                                out.push((sub_name.clone(), format!("{name}/{sub_name}"), sub_path));
                            }
                        }
                    } else if ft.is_file() && matches_ext(&path) {
                        let rel = if rel_prefix.is_empty() { name.clone() } else { format!("{rel_prefix}/{name}") };
                        out.push((name, rel, path));
                    }
                }
                Ok(())
            };
            walk(root, &root_name, 0, &mut listed)?;
            if !office_scope {
                let grouped: Vec<_> = listed
                    .iter()
                    .filter(|(_, _, p)| p.parent() != Some(root.as_path()))
                    .cloned()
                    .collect();
                if !grouped.is_empty() {
                    listed = grouped;
                }
            }
        } else {
            for path in &selected {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file").to_owned();
                listed.push((name.clone(), name, path.clone()));
            }
        }

        let mut payload = Vec::with_capacity(listed.len());
        for (name, relative_path, path) in listed {
            let meta = std::fs::metadata(&path).map_err(|_| "无法读取所选文件，请重新选择。".to_owned())?;
            if !meta.is_file() {
                continue;
            }
            if meta.len() > max_limit {
                return Err(if max_limit > 20 * 1024 * 1024 {
                    "单个素材最多 512 MB".into()
                } else {
                    "请选择 20 MB 以内的图片".into()
                });
            }
            let bytes = std::fs::read(&path).map_err(|_| "无法读取所选文件，请重新选择。".to_owned())?;
            let data_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            payload.push(json!({
                "name": name,
                "relativePath": relative_path,
                "dataBase64": data_base64,
            }));
        }
        let dir = if mode_clone == "directory" {
            selected[0].clone()
        } else {
            selected[0].parent().unwrap_or(&selected[0]).to_path_buf()
        };
        Ok((dir, payload))
    })
    .await
    .map_err(|_| "无法读取所选文件，请重新选择。")??;

    if let Some(slot) = slot {
        if !files.is_empty() {
            if let Ok(guard) = host.lock() {
                if let Some(server) = guard.as_ref() {
                    let _ = server.remember_rongjing_output_directory(slot, &directory);
                }
            }
        }
    }

    Ok(Some(json!({
        "directory": directory.to_string_lossy(),
        "files": files,
    })))
}
