use crate::file_identity::export_directory_is_current;
use super::{
    cdp,
    client::{valid_id, Connection},
    process,
};
use crate::{
    backend::{publishing::optional_json},
    file_identity::identify,
    workspace::write_json,
};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::json;
use std::{
    collections::{BTreeSet, HashSet},
    path::Path,
    sync::Mutex,
    time::Duration,
};
use url::Url;
use uuid::Uuid;

const MARKER: &str = "--tuyan-workbench-window=";
const LAUNCH_RECEIPTS: &str = "bitbrowser-unconfirmed-launches.json";

#[derive(Default)]
pub(super) struct Registry {
    in_use: Mutex<HashSet<String>>,
    launches: Mutex<()>,
}

pub(super) struct Use<'a> {
    registry: &'a Registry,
    profile: String,
    app_data: &'a Path,
}

impl Registry {
    pub(super) fn take<'a>(&'a self, app_data: &'a Path, profile: &str) -> Result<Use<'a>, String> {
        if !valid_id(profile) {
            return Err("比特窗口编号无效".into());
        }
        let mut active = self.in_use.lock().map_err(|_| "比特窗口使用状态暂不可读")?;
        if !active.insert(profile.to_owned()) {
            return Err("原比特窗口正在执行另一项操作".into());
        }
        Ok(Use {
            registry: self,
            profile: profile.into(),
            app_data,
        })
    }
}

impl Drop for Use<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.registry.in_use.lock() {
            active.remove(&self.profile);
        }
    }
}

impl Use<'_> {
    fn set_uncertain(&self, value: bool) -> Result<(), String> {
        self.with_launches(|entries| {
            let changed = if value {
                entries.insert(self.profile.clone())
            } else {
                entries.remove(&self.profile)
            };
            Ok(((), changed))
        })
    }

    fn ensure_no_uncertain_launch(&self) -> Result<(), String> {
        self.with_launches(|entries| {
            if entries.contains(&self.profile) {
                return Err("原比特窗口启动结果待核对，请在比特中检查状态".into());
            }
            Ok(((), false))
        })
    }

    fn with_launches<T>(
        &self,
        change: impl FnOnce(&mut BTreeSet<String>) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        let _lease = self
            .registry
            .launches
            .lock()
            .map_err(|_| "比特启动记录不可用")?;
        let root = Dir::open_ambient_dir(self.app_data, ambient_authority())
            .map_err(|_| "比特启动记录目录不可用")?;
        let opened = root
            .try_clone()
            .map_err(|_| "比特启动记录目录无法核对")?
            .into_std_file();
        let identity = identify(&opened).map_err(|_| "比特启动记录目录无法核对")?;
        if !export_directory_is_current(self.app_data, &identity) {
            return Err("比特启动记录目录已变化".into());
        }
        let json = optional_json(Some(&root), LAUNCH_RECEIPTS)?.unwrap_or_else(|| json!([]));
        let mut entries: BTreeSet<String> =
            serde_json::from_value(json).map_err(|_| "比特启动记录格式无效")?;
        if entries.iter().any(|entry| !valid_id(entry)) {
            return Err("比特启动记录包含无效窗口".into());
        }
        let (result, changed) = change(&mut entries)?;
        if changed {
            if !export_directory_is_current(self.app_data, &identity) {
                return Err("比特启动记录目录已变化".into());
            }
            write_json(&self.app_data.join(LAUNCH_RECEIPTS), &json!(entries))
                .map_err(|_| "比特启动记录无法保存")?;
            #[cfg(unix)]
            opened.sync_all().map_err(|_| "比特启动记录无法同步")?;
        }
        Ok(result)
    }

    pub(super) async fn acquire(
        &self,
        connection: &Connection,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Window, String> {
        if let Some(endpoint) = existing(connection, &self.profile, guard).await? {
            self.set_uncertain(false)?;
            return Ok(Window {
                endpoint,
                started: None,
                requested: false,
            });
        }
        self.ensure_no_uncertain_launch()?;
        let marker = format!("{MARKER}{}", Uuid::new_v4());
        guard()?;
        self.set_uncertain(true)?;
        if let Err(error) = guard() {
            self.set_uncertain(false)?;
            return Err(error);
        }
        let issued = connection.launch(&self.profile, &marker).await;
        guard()?;
        let endpoint = match existing(connection, &self.profile, guard).await? {
            Some(endpoint) => endpoint,
            None => return Err("原比特窗口启动结果待核对，请在比特中检查状态".into()),
        };
        self.set_uncertain(false)?;
        let started = if issued.as_ref() == Ok(&endpoint) {
            match connection.alive_pid(&self.profile).await {
                Ok(Some(pid)) if process::owns(pid, &marker).unwrap_or(false) => {
                    Some(Started { pid, marker })
                }
                _ => None,
            }
        } else {
            None
        };
        guard()?;
        Ok(Window {
            endpoint,
            started,
            requested: true,
        })
    }

    pub(super) async fn release(
        &self,
        connection: &Connection,
        window: Window,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<bool, String> {
        self.confirm_current(connection, &window, guard).await?;
        let Some(started) = window.started else {
            return Ok(false);
        };
        if connection.alive_pid(&self.profile).await? != Some(started.pid)
            || !process::owns(started.pid, &started.marker)?
        {
            return Err("比特原窗口归属已变化，请检查当前窗口".into());
        }
        guard()?;
        // Target the inspected browser instance, since closing by profile ID
        // could hit a replacement window created between the last read and the command.
        let request = cdp::close_owned_window(&window.endpoint);
        for attempt in 0..21 {
            guard()?;
            if connection.alive_pid(&self.profile).await? != Some(started.pid)
                && !process::owns(started.pid, &started.marker)?
            {
                return Ok(true);
            }
            if attempt < 20 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        Err(if request.is_err() {
            "比特原窗口关闭结果待核对"
        } else {
            "比特原窗口还未确认关闭"
        }
        .into())
    }

    pub(super) async fn confirm_current(
        &self,
        connection: &Connection,
        window: &Window,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        self.confirm_endpoint(connection, &window.endpoint, guard)
            .await
    }

    pub(super) async fn confirm_endpoint(
        &self,
        connection: &Connection,
        endpoint: &Url,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        guard()?;
        if existing(connection, &self.profile, guard).await?.as_ref() != Some(endpoint) {
            return Err("比特原窗口归属已变化，请检查当前窗口".into());
        }
        guard()
    }
}

pub(super) struct Window {
    pub(super) endpoint: Url,
    started: Option<Started>,
    pub(super) requested: bool,
}

struct Started {
    pid: u32,
    marker: String,
}

pub(super) fn valid_marker(marker: &str) -> bool {
    marker
        .strip_prefix(MARKER)
        .and_then(|id| Uuid::parse_str(id).ok())
        .is_some_and(|id| marker == format!("{MARKER}{id}"))
}

async fn existing(
    connection: &Connection,
    profile: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Option<Url>, String> {
    if let Some(endpoint) = connection.opened_window(profile, guard).await? {
        return Ok(Some(endpoint));
    }
    guard()?;
    let pid = connection.alive_pid(profile).await?;
    #[cfg(target_os = "macos")]
    if let Some(local) = process::find_window(profile)? {
        if pid.is_some_and(|pid| pid != local.pid) {
            return Err("比特原窗口的进程号不一致".into());
        }
        guard()?;
        let endpoint = super::client::devtools_version(local.port).await?;
        if endpoint.path() != local.target
            || process::find_window(profile)?.as_ref() != Some(&local)
        {
            return Err("比特原窗口的调试地址已变化".into());
        }
        return Ok(Some(endpoint));
    }
    if pid.is_some() {
        for attempt in 0..4 {
            if let Some(endpoint) = connection.opened_window(profile, guard).await? {
                return Ok(Some(endpoint));
            }
            if attempt < 3 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        return Err("比特原窗口已在运行，调试端口尚未就绪".into());
    }
    guard()?;
    Ok(None)
}

#[cfg(test)]
#[test]
fn bitbrowser_launch_receipt_survives_restart_and_serializes_the_original_window() {
    let directory = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(directory.path()).unwrap();
    let first = Registry::default();
    let window = first.take(&root, "fixture-original").unwrap();
    assert!(first.take(&root, "fixture-original").is_err());
    window.set_uncertain(true).unwrap();
    drop(window);
    let restarted = Registry::default();
    let original = restarted.take(&root, "fixture-original").unwrap();
    assert!(original.ensure_no_uncertain_launch().is_err());
    let different = restarted.take(&root, "fixture-other").unwrap();
    different.ensure_no_uncertain_launch().unwrap();
    original.set_uncertain(false).unwrap();
    original.ensure_no_uncertain_launch().unwrap();
}
