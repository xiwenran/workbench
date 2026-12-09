use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

pub(crate) const UPDATES_DIR: &str = "updates";
pub(crate) const ACTIVE_DIR: &str = "active";
pub(crate) const PREVIOUS_DIR: &str = "previous";
pub(crate) const STAGING_DIR: &str = "staging";
pub(crate) const MANIFEST_FILE: &str = "manifest.json";
pub(crate) const STATE_FILE: &str = "state.json";
pub(crate) const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverlayAsset {
    pub(crate) file_name: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
    #[serde(default)]
    pub(crate) renderer_index_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackageAsset {
    pub(crate) file_name: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateManifest {
    pub(crate) schema_version: u32,
    pub(crate) version: String,
    pub(crate) commit: String,
    pub(crate) channel: String,
    #[serde(default)]
    pub(crate) published_at: String,
    #[serde(default)]
    pub(crate) notes: String,
    pub(crate) min_host_version: String,
    #[serde(default)]
    pub(crate) min_runtime_codex: Option<String>,
    #[serde(default)]
    pub(crate) requires_host_update: bool,
    #[serde(default)]
    pub(crate) requires_full_installer: bool,
    #[serde(default)]
    pub(crate) overlay: Option<OverlayAsset>,
    #[serde(default)]
    pub(crate) host_package: Option<PackageAsset>,
    #[serde(default)]
    pub(crate) full_installer: Option<PackageAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledOverlay {
    pub(crate) version: String,
    pub(crate) commit: String,
    pub(crate) channel: String,
    pub(crate) installed_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UpdateLevel {
    UpToDate,
    L1Overlay,
    L2Host,
    L3Full,
}

impl UpdateLevel {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::UpToDate => "up_to_date",
            Self::L1Overlay => "l1_overlay",
            Self::L2Host => "l2_host",
            Self::L3Full => "l3_full",
        }
    }
}

pub(crate) fn updates_root(app_data: &Path) -> PathBuf {
    app_data.join(UPDATES_DIR)
}

pub(crate) fn active_dir(app_data: &Path) -> PathBuf {
    updates_root(app_data).join(ACTIVE_DIR)
}

pub(crate) fn previous_dir(app_data: &Path) -> PathBuf {
    updates_root(app_data).join(PREVIOUS_DIR)
}

pub(crate) fn staging_dir(app_data: &Path) -> PathBuf {
    updates_root(app_data).join(STAGING_DIR)
}

pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+', ' ']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub(crate) fn host_satisfies(current_host: &str, min_host: &str) -> bool {
    match (parse_semver(current_host), parse_semver(min_host)) {
        (Some(cur), Some(min)) => cur >= min,
        _ => false,
    }
}

pub(crate) fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub(crate) fn read_bundled_metadata(resources: &Path) -> (Option<String>, Option<String>) {
    let Ok(bytes) = fs::read(resources.join("candidate.json")) else {
        return (None, None);
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return (None, None);
    };
    let commit = val["version"]
        .as_str()
        .and_then(|v| {
            let start = v.find('(')?;
            let end = v[start + 1..].find(')')?;
            Some(v[start + 1..start + 1 + end].trim().to_string())
        })
        .filter(|s| !s.is_empty());
    let codex = val["codex"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (commit, codex)
}

pub(crate) fn read_active_manifest(app_data: &Path) -> Option<UpdateManifest> {
    let bytes = fs::read(active_dir(app_data).join(MANIFEST_FILE)).ok()?;
    serde_json::from_slice::<UpdateManifest>(&bytes).ok()
}

pub(crate) fn classify_update(
    manifest: &UpdateManifest,
    current_host_version: &str,
    current_codex_version: Option<&str>,
    current_commit: Option<&str>,
) -> UpdateLevel {
    if let Some(cur) = current_commit {
        if !cur.is_empty() && cur.eq_ignore_ascii_case(manifest.commit.trim()) {
            return UpdateLevel::UpToDate;
        }
    }
    if manifest.requires_full_installer {
        return UpdateLevel::L3Full;
    }
    if let Some(required_codex) = manifest.min_runtime_codex.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        match current_codex_version {
            Some(cur_codex) if cur_codex == required_codex => {}
            _ => return UpdateLevel::L3Full,
        }
    }
    if manifest.requires_host_update || !host_satisfies(current_host_version, &manifest.min_host_version) {
        return UpdateLevel::L2Host;
    }
    if manifest.overlay.is_some() {
        UpdateLevel::L1Overlay
    } else if manifest.host_package.is_some() {
        UpdateLevel::L2Host
    } else {
        UpdateLevel::L3Full
    }
}

/// 正式版启动时解析前端目录：覆盖层校验通过则优先使用，任何异常静默回退到随包内置目录。
pub(crate) fn resolve_renderer_dir(
    app_data: &Path,
    bundled_renderer: &Path,
    bundled_resources: &Path,
) -> PathBuf {
    match verify_active_overlay(app_data, bundled_resources, HOST_VERSION) {
        Ok(renderer) => renderer,
        Err(_) => bundled_renderer.to_path_buf(),
    }
}

pub(crate) fn verify_active_overlay(
    app_data: &Path,
    bundled_resources: &Path,
    current_host_version: &str,
) -> Result<PathBuf, String> {
    let active = active_dir(app_data);
    let manifest_path = active.join(MANIFEST_FILE);
    let bytes = fs::read(&manifest_path).map_err(|_| "无可用增量覆盖清单")?;
    let manifest: UpdateManifest =
        serde_json::from_slice(&bytes).map_err(|_| "增量覆盖清单格式无效")?;
    if !host_satisfies(current_host_version, &manifest.min_host_version) {
        return Err("增量覆盖要求更高版本的宿主程序".into());
    }
    if let Some(required_codex) = manifest.min_runtime_codex.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let (_, bundled_codex) = read_bundled_metadata(bundled_resources);
        if bundled_codex.as_deref() != Some(required_codex) {
            return Err("增量覆盖要求更新的底层运行环境".into());
        }
    }
    let renderer = active.join("renderer");
    let index_html = renderer.join("index.html");
    if !index_html.is_file() || !renderer.join("assets").is_dir() {
        return Err("增量覆盖界面目录不完整".into());
    }
    if let Some(expected_sha) = manifest
        .overlay
        .as_ref()
        .and_then(|o| o.renderer_index_sha256.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actual = sha256_file(&index_html).map_err(|_| "无法读取增量入口文件校验和")?;
        if !actual.eq_ignore_ascii_case(expected_sha) {
            return Err("增量覆盖入口文件校验和不匹配".into());
        }
    }
    Ok(renderer)
}

/// 安全解压增量 ZIP 到目标目录（防止 Zip Slip 路径穿越与非法符号链接）。
pub(crate) fn extract_zip_safely(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let file = File::open(zip_path).map_err(|e| format!("无法打开增量压缩包：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("增量压缩包格式无效：{e}"))?;
    fs::create_dir_all(dest_dir).map_err(|e| format!("无法创建解压目录：{e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("读取压缩包条目失败：{e}"))?;
        let raw_name = entry.name().to_owned();
        if raw_name.contains('\\') || raw_name.contains('\0') {
            return Err(format!("压缩包包含非法路径：{raw_name}"));
        }
        let rel = Path::new(&raw_name);
        for comp in rel.components() {
            match comp {
                Component::Normal(_) | Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("压缩包包含越界路径：{raw_name}"));
                }
            }
        }
        let out_path = dest_dir.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建目录失败：{e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败：{e}"))?;
            }
            let mut outfile =
                File::create(&out_path).map_err(|e| format!("写入解压文件失败：{e}"))?;
            io::copy(&mut entry, &mut outfile).map_err(|e| format!("解压文件内容失败：{e}"))?;
        }
    }
    Ok(())
}

/// 校验增量包并将其原子切换到 updates/active/，旧版备份至 updates/previous/。
pub(crate) fn install_overlay_zip(
    app_data: &Path,
    bundled_resources: &Path,
    manifest: &UpdateManifest,
    zip_path: &Path,
    current_host_version: &str,
) -> Result<InstalledOverlay, String> {
    let overlay = manifest
        .overlay
        .as_ref()
        .ok_or_else(|| "当前更新清单不包含轻量覆盖包".to_string())?;
    let actual_size = fs::metadata(zip_path)
        .map_err(|e| format!("无法读取已下载的增量包：{e}"))?
        .len();
    if overlay.size > 0 && actual_size != overlay.size {
        return Err(format!(
            "增量包大小不匹配（预期 {} 字节，实际 {} 字节）",
            overlay.size, actual_size
        ));
    }
    let actual_sha = sha256_file(zip_path).map_err(|e| format!("计算增量包校验和失败：{e}"))?;
    if !actual_sha.eq_ignore_ascii_case(overlay.sha256.trim()) {
        return Err("增量包 SHA-256 校验失败，已终止安装".into());
    }
    if !host_satisfies(current_host_version, &manifest.min_host_version) {
        return Err(format!(
            "当前宿主版本 {} 低于该更新要求的 {}",
            current_host_version, manifest.min_host_version
        ));
    }

    let root = updates_root(app_data);
    fs::create_dir_all(&root).map_err(|e| format!("无法创建更新目录：{e}"))?;
    let unpacked = staging_dir(app_data).join("unpacked");
    if unpacked.exists() {
        let _ = fs::remove_dir_all(&unpacked);
    }
    extract_zip_safely(zip_path, &unpacked)?;

    let renderer = unpacked.join("renderer");
    let index_html = renderer.join("index.html");
    if !index_html.is_file() || !renderer.join("assets").is_dir() {
        let _ = fs::remove_dir_all(&unpacked);
        return Err("解压后的增量包缺少完整的 renderer 界面目录".into());
    }
    if let Some(expected_index) = overlay
        .renderer_index_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actual_index = sha256_file(&index_html).map_err(|_| "无法校验界面入口文件")?;
        if !actual_index.eq_ignore_ascii_case(expected_index) {
            let _ = fs::remove_dir_all(&unpacked);
            return Err("界面入口文件校验和不匹配".into());
        }
    }

    let manifest_bytes =
        serde_json::to_vec_pretty(manifest).map_err(|e| format!("序列化更新清单失败：{e}"))?;
    fs::write(unpacked.join(MANIFEST_FILE), &manifest_bytes)
        .map_err(|e| format!("写入更新清单失败：{e}"))?;

    // 原子三槽切换：active -> previous, unpacked -> active
    let active = active_dir(app_data);
    let previous = previous_dir(app_data);
    if previous.exists() {
        let _ = fs::remove_dir_all(&previous);
    }
    let had_active = active.exists();
    if had_active {
        fs::rename(&active, &previous).map_err(|e| format!("备份旧增量版本失败：{e}"))?;
    }
    if let Err(err) = fs::rename(&unpacked, &active) {
        if had_active && previous.exists() {
            let _ = fs::rename(&previous, &active);
        }
        return Err(format!("切换到新增量版本失败：{err}"));
    }

    // 最终验收一次 active 目录完整性
    if let Err(err) = verify_active_overlay(app_data, bundled_resources, current_host_version) {
        let _ = fs::remove_dir_all(&active);
        if had_active && previous.exists() {
            let _ = fs::rename(&previous, &active);
        }
        return Err(format!("新增量版本启动前校验失败，已自动回退：{err}"));
    }

    let now = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let installed = InstalledOverlay {
        version: manifest.version.clone(),
        commit: manifest.commit.clone(),
        channel: manifest.channel.clone(),
        installed_at: now,
    };
    if let Ok(state_bytes) = serde_json::to_vec_pretty(&installed) {
        let _ = fs::write(root.join(STATE_FILE), state_bytes);
    }
    Ok(installed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_test_zip(zip_path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(zip_path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (name, content) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(content).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn classifies_update_levels_correctly() {
        let base = UpdateManifest {
            schema_version: 1,
            version: "1.1.0".into(),
            commit: "abc12345".into(),
            channel: "release".into(),
            published_at: "2026-12-09T00:00:00Z".into(),
            notes: "界面优化".into(),
            min_host_version: "1.1.0".into(),
            min_runtime_codex: Some("0.169.1".into()),
            requires_host_update: false,
            requires_full_installer: false,
            overlay: Some(OverlayAsset {
                file_name: "overlay.zip".into(),
                sha256: "0".repeat(64),
                size: 100,
                renderer_index_sha256: None,
            }),
            host_package: None,
            full_installer: None,
        };
        assert_eq!(
            classify_update(&base, "1.1.0", Some("0.169.1"), Some("abc12345")),
            UpdateLevel::UpToDate
        );
        assert_eq!(
            classify_update(&base, "1.1.0", Some("0.169.1"), Some("old00000")),
            UpdateLevel::L1Overlay
        );
        assert_eq!(
            classify_update(&base, "1.0.9", Some("0.169.1"), Some("old00000")),
            UpdateLevel::L2Host
        );
        assert_eq!(
            classify_update(&base, "1.1.0", Some("0.163.0"), Some("old00000")),
            UpdateLevel::L3Full
        );
        let mut host_req = base.clone();
        host_req.requires_host_update = true;
        assert_eq!(
            classify_update(&host_req, "1.1.0", Some("0.169.1"), Some("old00000")),
            UpdateLevel::L2Host
        );
    }

    #[test]
    fn install_overlay_validates_sha_and_resolves_renderer() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = dir.path().join("appData");
        let resources = dir.path().join("resources");
        let bundled_renderer = resources.join("renderer");
        fs::create_dir_all(&app_data).unwrap();
        fs::create_dir_all(bundled_renderer.join("assets")).unwrap();
        fs::write(bundled_renderer.join("index.html"), b"bundled").unwrap();
        fs::write(
            resources.join("candidate.json"),
            r#"{"version":"v1.1.0 (old11111)","codex":"0.169.1","channel":"production"}"#,
        )
        .unwrap();

        let zip_path = dir.path().join("overlay.zip");
        let index_bytes = b"<html>overlay-v2</html>";
        write_test_zip(
            &zip_path,
            &[
                ("renderer/index.html", index_bytes),
                ("renderer/assets/app.js", b"console.log(2);"),
            ],
        );
        let zip_sha = sha256_file(&zip_path).unwrap();
        let zip_size = fs::metadata(&zip_path).unwrap().len();
        let index_sha = hex_lower(&Sha256::digest(index_bytes));

        let manifest = UpdateManifest {
            schema_version: 1,
            version: "1.1.0".into(),
            commit: "new22222".into(),
            channel: "release".into(),
            published_at: "2026-12-09T00:00:00Z".into(),
            notes: "新界面".into(),
            min_host_version: "1.1.0".into(),
            min_runtime_codex: Some("0.169.1".into()),
            requires_host_update: false,
            requires_full_installer: false,
            overlay: Some(OverlayAsset {
                file_name: "overlay.zip".into(),
                sha256: zip_sha,
                size: zip_size,
                renderer_index_sha256: Some(index_sha),
            }),
            host_package: None,
            full_installer: None,
        };

        // 安装前应使用随包内置目录
        assert_eq!(
            resolve_renderer_dir(&app_data, &bundled_renderer, &resources),
            bundled_renderer
        );

        let installed =
            install_overlay_zip(&app_data, &resources, &manifest, &zip_path, "1.1.0").unwrap();
        assert_eq!(installed.commit, "new22222");

        // 安装后应优先解析到覆盖层
        let resolved = resolve_renderer_dir(&app_data, &bundled_renderer, &resources);
        assert_eq!(resolved, active_dir(&app_data).join("renderer"));

        // 若覆盖层文件被篡改，自动静默回退到随包内置目录
        fs::write(resolved.join("index.html"), b"tampered").unwrap();
        assert_eq!(
            resolve_renderer_dir(&app_data, &bundled_renderer, &resources),
            bundled_renderer
        );
    }

    #[test]
    fn rejects_zip_slip_path_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("evil.zip");
        write_test_zip(&zip_path, &[("../escape.txt", b"boom")]);
        let err = extract_zip_safely(&zip_path, &dir.path().join("out")).unwrap_err();
        assert!(err.contains("越界路径"));
    }
}
