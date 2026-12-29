use crate::backend::document_export::StopToken;
use crate::workspace::RongjingOutputSlot;
use serde_json::{json, Value};
use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{Arc, Mutex},
};
use tauri::{State, Url, WebviewWindow};
use uuid::Uuid;

pub struct TrustedOrigin(pub Url);

#[tauri::command]
pub(crate) async fn workbench_open_external_link(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    href: String,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let url = external_http_url(&href)?;
    tauri::async_runtime::spawn_blocking(move || crate::fs_util::open_in_browser(&url))
        .await
        .map_err(|_| "浏览器未能打开链接")?
}

fn external_http_url(href: &str) -> Result<Url, String> {
    if href.len() > 8192 || href.chars().any(|ch| ch.is_control() || ch == '\\') {
        return Err("链接地址无效".into());
    }
    Url::parse(href)
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
        })
        .ok_or_else(|| "链接须为有效的 HTTP 或 HTTPS 地址".into())
}

#[cfg(test)]
#[test]
fn desktop_links_keep_native_http_scheme_and_credential_checks() {
    assert!(external_http_url("https://example.com/old-entry").is_ok());
    assert!(external_http_url("http://127.0.0.1:12345/preview").is_ok());
    for target in [
        "file:///tmp/example",
        "https://user@example.com/",
        "javascript:alert(1)",
    ] {
        assert!(external_http_url(target).is_err());
    }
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

    #[cfg(test)]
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

fn rongjing_output_dialog<'a>(
    window: &'a WebviewWindow,
    host: &Mutex<Option<crate::backend::Server>>,
    slot: RongjingOutputSlot,
    title: &str,
) -> Result<crate::native_dialog::WindowFileDialog<'a>, String> {
    let previous = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?
        .rongjing_output_directory(slot)?;
    let dialog = crate::native_dialog::WindowFileDialog::new(window).set_title(title);
    Ok(match previous.filter(|path| path.is_dir()) {
        Some(directory) => dialog.set_directory(directory),
        None => dialog,
    })
}

#[tauri::command]
pub async fn workbench_pick_rongjing_output(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    slot: String,
) -> Result<Option<std::path::PathBuf>, String> {
    verify_origin(&window, &origin)?;
    let parsed = RongjingOutputSlot::from_output_scope(&slot).ok_or("导出槽位无效")?;
    let Some(folder) = rongjing_output_dialog(&window, &host, parsed, "选择导出文件夹")?
        .pick_folder().await else { return Ok(None); };
    verify_origin(&window, &origin)?;
    let select = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_output_picker(parsed);
    let path = folder.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || select(path)).await
        .map_err(|_| "未能登记导出文件夹")?.map(Some)
}

#[tauri::command]
pub async fn workbench_rongjing_output(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    slot: String,
) -> Result<Option<std::path::PathBuf>, String> {
    verify_origin(&window, &origin)?;
    let parsed = RongjingOutputSlot::from_output_scope(&slot).ok_or("导出槽位无效")?;
    let read = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_output_reader(parsed);
    tauri::async_runtime::spawn_blocking(read).await.map_err(|_| "导出文件夹无法读取")?
}

#[tauri::command]
pub async fn workbench_start_rongjing_operation(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: String,
    input: Value,
    slot: String,
    directory: Option<std::path::PathBuf>,
) -> Result<Value, String> {
    verify_origin(&window, &origin)?;
    let parsed = RongjingOutputSlot::from_output_scope(&slot).ok_or("导出槽位无效")?;
    let start = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_operation_starter();
    tauri::async_runtime::spawn_blocking(move || start(project, input, parsed, directory)).await
        .map_err(|_| "任务未能启动")?
}

#[tauri::command]
pub async fn workbench_reveal_rongjing_output(
    window: WebviewWindow,
    origin: State<'_, TrustedOrigin>,
    host: State<'_, Mutex<Option<crate::backend::Server>>>,
    project: Option<String>,
    slot: Option<String>,
    directory: std::path::PathBuf,
) -> Result<(), String> {
    verify_origin(&window, &origin)?;
    let parsed = match slot.as_deref() {
        Some(value) if !value.is_empty() => Some(RongjingOutputSlot::from_output_scope(value).ok_or("导出槽位无效")?),
        _ => None,
    };
    let reveal = host.lock().map_err(|_| "工作台服务暂不可用")?
        .as_ref().ok_or("工作台服务已停止")?.rongjing_output_revealer();
    tauri::async_runtime::spawn_blocking(move || reveal(project, parsed, directory)).await
        .map_err(|_| "未能打开导出文件夹")?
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
    let Some(chosen) = crate::native_dialog::WindowFileDialog::new(&window)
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
    let folder = crate::native_dialog::WindowFileDialog::new(&window)
        .set_title("选择项目目录")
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

fn verify_origin(window: &WebviewWindow, origin: &TrustedOrigin) -> Result<(), String> {
    let observed = window.url().map_err(|_| "无法确认工作台窗口来源")?;
    if window.label() != "workbench" || observed.origin() != origin.0.origin() {
        return Err("当前窗口不能访问文件选择器".into());
    }
    Ok(())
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

    let mut dialog = crate::native_dialog::WindowFileDialog::new(&window)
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
