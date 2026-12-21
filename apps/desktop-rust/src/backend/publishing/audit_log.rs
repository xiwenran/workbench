use crate::file_identity::{export_directory_is_current, identify};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde::Serialize;
use std::{
    io::{ErrorKind, Write},
    path::Path,
    sync::{Mutex, OnceLock},
};
use time::{macros::offset, OffsetDateTime};

const MAX_MONTHLY_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 8 * 1024;
const MAX_LABEL_CHARS: usize = 120;
const MAX_ERROR_CHARS: usize = 240;

static PROCESS_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::backend::publishing) struct MediaAudit {
    pub image_count: usize,
    pub video_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_ratio_ok: Option<bool>,
}

#[derive(Clone, Debug)]
pub(in crate::backend::publishing) struct AuditEvent {
    pub action: &'static str,
    pub outcome: &'static str,
    pub project_id: String,
    pub platform: String,
    pub account: String,
    pub record_id: String,
    pub title: String,
    pub scheduled_at: Option<String>,
    pub media: Option<MediaAudit>,
    pub retries: u8,
    pub task_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireAuditEvent {
    schema: u8,
    ts: String,
    action: &'static str,
    outcome: &'static str,
    project_id: String,
    platform: String,
    account: String,
    record_id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheduled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<MediaAudit>,
    retries: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// 将事件追加到 `{app_data}/zhifa/audit-logs/upload-audit-YYYY-MM.jsonl`。
/// 失败时仅打印脱敏告警，绝不阻塞主导入/发布流程。
pub(in crate::backend::publishing) fn record(app_data: &Path, event: AuditEvent) {
    if let Err(err) = append_at(app_data, event, OffsetDateTime::now_utc()) {
        eprintln!("发布审计日志未写入：{}", sanitize_text(&err, MAX_ERROR_CHARS));
    }
}

pub(in crate::backend::publishing) fn format_beijing_ms(ms: i64) -> Option<String> {
    let secs = ms.div_euclid(1000);
    let dt = OffsetDateTime::from_unix_timestamp(secs)
        .ok()?
        .to_offset(offset!(+8));
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}+08:00",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    ))
}

#[cfg(any(feature = "desktop", test))]
pub(in crate::backend::publishing) fn inspect_cover_dimensions<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
) -> Result<Option<(u32, u32, String, bool)>, String> {
    let pos = reader.stream_position().map_err(|_| "封面文件位置无法读取")?;
    let dimensions = (|| -> Option<(u32, u32)> {
        let img = image::ImageReader::new(std::io::BufReader::new(&mut *reader))
            .with_guessed_format()
            .ok()?;
        img.into_dimensions().ok()
    })();
    reader
        .seek(std::io::SeekFrom::Start(pos))
        .map_err(|_| "封面文件流归位失败")?;
    Ok(dimensions
        .and_then(|(width, height)| classify_cover_ratio(width, height).map(|(r, ok)| (width, height, r, ok))))
}

#[cfg(any(feature = "desktop", test))]
pub(in crate::backend::publishing) fn classify_cover_ratio(
    width: u32,
    height: u32,
) -> Option<(String, bool)> {
    if width == 0 || height == 0 {
        return None;
    }
    let aspect = f64::from(width) / f64::from(height);
    if (aspect - 0.75).abs() <= 0.03 {
        Some(("3:4".to_owned(), true))
    } else {
        Some((format!("{aspect:.2}:1"), false))
    }
}

fn append_at(app_data: &Path, event: AuditEvent, now_utc: OffsetDateTime) -> Result<(), String> {
    let now_bj = now_utc.to_offset(offset!(+8));
    let file_name = format!(
        "upload-audit-{:04}-{:02}.jsonl",
        now_bj.year(),
        u8::from(now_bj.month())
    );
    let ts = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}+08:00",
        now_bj.year(),
        u8::from(now_bj.month()),
        now_bj.day(),
        now_bj.hour(),
        now_bj.minute(),
        now_bj.second()
    );
    let wire = WireAuditEvent {
        schema: 1,
        ts,
        action: event.action,
        outcome: event.outcome,
        project_id: sanitize_text(&event.project_id, 64),
        platform: sanitize_text(&event.platform, 32),
        account: sanitize_text(&event.account, MAX_LABEL_CHARS),
        record_id: sanitize_text(&event.record_id, 96),
        title: sanitize_text(&event.title, MAX_LABEL_CHARS),
        scheduled_at: event
            .scheduled_at
            .map(|value| sanitize_text(&value, 40))
            .filter(|value| !value.is_empty()),
        media: event.media,
        retries: event.retries,
        task_id: event
            .task_id
            .map(|value| sanitize_text(&value, 96))
            .filter(|value| !value.is_empty()),
        error: event
            .error
            .map(|value| sanitize_text(&value, MAX_ERROR_CHARS))
            .filter(|value| !value.is_empty()),
    };
    let mut line = serde_json::to_string(&wire).map_err(|_| "审计事件序列化失败")?;
    line.push('\n');
    if line.len() > MAX_LINE_BYTES {
        return Err("审计事件超过单行体积上限".into());
    }

    let _proc_guard = PROCESS_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "审计日志进程锁不可用")?;

    let root = Dir::open_ambient_dir(app_data, ambient_authority())
        .map_err(|_| "审计根目录无法打开")?;
    let root_file = root
        .try_clone()
        .map_err(|_| "审计根目录无法核对")?
        .into_std_file();
    let root_id = identify(&root_file).map_err(|_| "审计根目录无法核对")?;
    if !export_directory_is_current(app_data, &root_id) {
        return Err("审计根目录已变化".into());
    }

    let zhifa = open_or_create_private_dir(&root, "zhifa")?;
    let logs = open_or_create_private_dir(&zhifa, "audit-logs")?;
    let _file_lock = lock_audit_dir(&logs)?;

    let mut options = OpenOptions::new();
    options
        .create(true)
        .append(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let mut file = logs
        .open_with(&file_name, &options)
        .map_err(|_| "无法打开审计日志文件")?
        .into_std();
    let meta = file.metadata().map_err(|_| "无法读取审计日志属性")?;
    if !meta.is_file() || !identify(&file).is_ok_and(|id| id.links == 1) {
        return Err("审计日志文件形式无效".into());
    }
    if meta.len().saturating_add(line.len() as u64) > MAX_MONTHLY_FILE_BYTES {
        return Err("当月审计日志已达 50 MiB 上限".into());
    }
    if !export_directory_is_current(app_data, &root_id) {
        return Err("审计根目录已变化".into());
    }
    file.write_all(line.as_bytes())
        .map_err(|_| "审计日志写入失败")?;
    Ok(())
}

fn open_or_create_private_dir(parent: &Dir, name: &str) -> Result<Dir, String> {
    let mut builder = cap_std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match parent.create_dir_with(name, &builder) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(_) => return Err("无法创建审计日志目录".into()),
    }
    let meta = parent
        .symlink_metadata(name)
        .map_err(|_| "无法核对审计日志目录")?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("审计日志目录形式无效".into());
    }
    parent
        .open_dir_nofollow(name)
        .map_err(|_| "无法安全打开审计日志目录".into())
}

fn lock_audit_dir(dir: &Dir) -> Result<std::fs::File, String> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let file = dir
        .open_with(".audit.lock", &options)
        .map_err(|_| "无法锁定审计日志目录")?
        .into_std();
    if !file.metadata().is_ok_and(|info| info.is_file())
        || !identify(&file).is_ok_and(|id| id.links == 1)
    {
        return Err("审计日志锁文件无效".into());
    }
    for attempt in 0..20 {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) if attempt < 19 => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return Err("审计日志跨进程锁暂忙".into()),
        }
    }
    Err("审计日志跨进程锁获取超时".into())
}

struct Sanitizer {
    auth_header: regex::Regex,
    cookie_header: regex::Regex,
    echo_token_header: regex::Regex,
    bearer: regex::Regex,
    url_creds: regex::Regex,
    file_url: regex::Regex,
    secret_tokens: regex::Regex,
    home_paths: regex::Regex,
    non_ascii_abs_path: regex::Regex,
}

static SANITIZER: OnceLock<Sanitizer> = OnceLock::new();

fn sanitizer() -> &'static Sanitizer {
    SANITIZER.get_or_init(|| Sanitizer {
        auth_header: regex::Regex::new(
            r#"(?i)\bauthorization\s*:\s*(?:(?:bearer|basic|token)\s+)?[^\s"'`<>，。；）】]+"#,
        )
        .unwrap(),
        cookie_header: regex::Regex::new(
            r#"(?i)\bcookie\s*:\s*[^"'`<>\r\n，。）】]+(?:;\s*[^"'`<>\r\n，。）】]+)*"#,
        )
        .unwrap(),
        echo_token_header: regex::Regex::new(
            r#"(?i)\bx-echo-[a-z0-9_-]*token\s*[:=]\s*[^\s"'`<>,;，。；）】]+"#,
        )
        .unwrap(),
        bearer: regex::Regex::new(r#"(?i)\bbearer\s+[^\s"'`<>,;，。；）】]+"#).unwrap(),
        url_creds: regex::Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^\s/@]+:[^\s/@]+@").unwrap(),
        file_url: regex::Regex::new(r#"(?i)file://[^\s"'`<>，。；）】]+"#).unwrap(),
        secret_tokens: regex::Regex::new(
            r#"(?i)(?:^|[^a-z0-9_])(sk-[a-z0-9_-]{4,}|cli_[a-z0-9_-]{4,}|[tu]-[a-z0-9_-]{10,})"#,
        )
        .unwrap(),
        home_paths: regex::Regex::new(
            r#"(?i)(?:/users/|/home/|c:\\users\\|c:/users/)[^\s"'`<>,;，。；：）】]+(?: [^\s"'`<>,;，。；：）】]+[/\\][^\s"'`<>,;，。；：）】]+)*(?: [^\s"'`<>,;，。；：）】]+\.[a-z0-9]{1,8})?"#,
        )
        .unwrap(),
        non_ascii_abs_path: regex::Regex::new(
            r#"/[^\s"'`<>，。；：（）()\[\]]*[^\x00-\x7F][^\s"'`<>，。；：（）()\[\]]*"#,
        )
        .unwrap(),
    })
}

pub(in crate::backend::publishing) fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let mut normalized = String::with_capacity(raw.len().min(max_chars * 4));
    let mut prev_space = false;
    for ch in raw.chars() {
        let mapped = if ch.is_control() { ' ' } else { ch };
        if mapped.is_whitespace() {
            if !prev_space && !normalized.is_empty() {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(mapped);
            prev_space = false;
        }
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let s = sanitizer();
    let step = s.auth_header.replace_all(trimmed, "Authorization: <redacted>");
    let step = s.cookie_header.replace_all(&step, "Cookie: <redacted>");
    let step = s.echo_token_header.replace_all(&step, "X-Echo-Token: <redacted>");
    let step = s.bearer.replace_all(&step, "Bearer <redacted>");
    let step = s.url_creds.replace_all(&step, "${1}<redacted>@");
    let step = s.file_url.replace_all(&step, "<local-path>");
    let step = s.secret_tokens.replace_all(&step, |caps: &regex::Captures| {
        let full = caps.get(0).unwrap().as_str();
        let secret = caps.get(1).unwrap().as_str();
        let prefix_len = full.len() - secret.len();
        format!("{}<redacted>", &full[..prefix_len])
    });
    let step = s.home_paths.replace_all(&step, "<local-path>");
    let step = s.non_ascii_abs_path.replace_all(&step, "<local-path>");

    let mut result = String::new();
    for (idx, ch) in step.chars().enumerate() {
        if idx >= max_chars {
            result.push('…');
            break;
        }
        result.push(ch);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn monthly_jsonl_appends_sanitized_events_and_enforces_private_mode() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = dunce::canonicalize(temp.path()).unwrap();
        let now = OffsetDateTime::from_unix_timestamp(1_797_830_400).unwrap(); // 2026-12-21T13:20:00+08:00
        append_at(
            &app_data,
            AuditEvent {
                action: "import_create",
                outcome: "failed",
                project_id: "proj-1".into(),
                platform: "xiaohongshu".into(),
                account: "李老师PPT工坊".into(),
                record_id: "rec123".into(),
                title: "四年级语文\n期末复习".into(),
                scheduled_at: Some("2026-12-21T14:00:00+08:00".into()),
                media: Some(MediaAudit {
                    image_count: 4,
                    video_count: 0,
                    cover_width: Some(1242),
                    cover_height: Some(1656),
                    cover_ratio: Some("3:4".into()),
                    cover_ratio_ok: Some(true),
                }),
                retries: 2,
                task_id: Some("task-88".into()),
                error: Some(
                    "Authorization: Bearer topsecret999 Cookie: sid=1; SUB=subval; SUBP=subpval，读取失败：/Users/alice/My Folder/封面.png，中文路径：/中文目录/a.png，\"sk-abc123456\" token=t-feishutoken12345 app_id=cli_secret999 https://user:pwd@example.com/a"
                        .into(),
                ),
            },
            now,
        )
        .unwrap();

        let log_path = app_data.join("zhifa/audit-logs/upload-audit-2026-12.jsonl");
        let content = std::fs::read_to_string(&log_path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["schema"], 1);
        assert_eq!(parsed["action"], "import_create");
        assert_eq!(parsed["outcome"], "failed");
        assert_eq!(parsed["media"]["coverRatio"], "3:4");
        assert_eq!(parsed["media"]["coverRatioOk"], true);
        let err = parsed["error"].as_str().unwrap();
        for leaked in [
            "topsecret999",
            "sid=1",
            "subval",
            "subpval",
            "alice",
            "My Folder",
            "中文目录",
            "sk-abc",
            "t-feishutoken",
            "cli_secret",
            "pwd@",
        ] {
            assert!(!err.contains(leaked), "leaked `{leaked}` in err={err}");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&log_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn inspect_cover_dimensions_reads_png_header_and_rewinds() {
        let mut buf = Cursor::new(Vec::new());
        let img = image::RgbaImage::new(300, 400);
        img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        buf.set_position(0);
        let (w, h, ratio, ok) = inspect_cover_dimensions(&mut buf).unwrap().unwrap();
        assert_eq!((w, h, ratio.as_str(), ok), (300, 400, "3:4", true));
        assert_eq!(buf.position(), 0);

        let mut wide_buf = Cursor::new(Vec::new());
        let wide = image::RgbaImage::new(400, 300);
        wide.write_to(&mut wide_buf, image::ImageFormat::Png).unwrap();
        wide_buf.set_position(0);
        let (w2, h2, ratio2, ok2) = inspect_cover_dimensions(&mut wide_buf).unwrap().unwrap();
        assert_eq!((w2, h2, ratio2.as_str(), ok2), (400, 300, "1.33:1", false));
        assert_eq!(wide_buf.position(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn audit_log_rejects_symlink_directory() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = dunce::canonicalize(temp.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(app_data.join("zhifa")).unwrap();
        std::os::unix::fs::symlink(outside.path(), app_data.join("zhifa/audit-logs")).unwrap();
        let now = OffsetDateTime::from_unix_timestamp(1_797_830_400).unwrap();
        let err = append_at(
            &app_data,
            AuditEvent {
                action: "publish_auto",
                outcome: "succeeded",
                project_id: "p".into(),
                platform: "xiaohongshu".into(),
                account: "a".into(),
                record_id: "r".into(),
                title: "t".into(),
                scheduled_at: None,
                media: None,
                retries: 0,
                task_id: None,
                error: None,
            },
            now,
        )
        .unwrap_err();
        assert!(err.contains("无效") || err.contains("无法"));
    }
}
