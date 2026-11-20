use super::research_control::Control;
use crate::media::video::Tools;
use crate::workspace::research::downloads::{works_id, VIDEO_LIMIT};
use serde_json::{json, Value};
use std::{
    error::Error,
    ffi::{OsStr, OsString},
    fs,
    io::{Read, Write},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

#[path = "research_youtube_proxy.rs"]
mod proxy;

pub(super) const RESERVATION: u64 = 3 * VIDEO_LIMIT + 128 * 1024 * 1024;
const CAPTIONS: &[&str] = &["en", "zh", "zh-Hans", "zh-Hant"];

pub(super) struct Download {
    pub title: String,
    pub description: String,
    pub author: String,
    pub files: Vec<String>,
}

pub(super) fn collect(
    resources: &Path,
    stage: &Path,
    id: &str,
    control: &Control,
) -> Result<Download, Box<dyn Error>> {
    if !works_id("youtube", id) {
        return Err("YouTube 作品编号无效".into());
    }
    let bundle = crate::candidate::youtube_download_root(resources)?;
    let python = bundle.join("python/bin/python3").canonicalize()?;
    let tools = Tools::load(resources).map_err(|_| "此工作台版本缺少已核验的媒体处理组件")?;
    let runner = Runner {
        stage,
        readable: [&bundle, &tools.ffmpeg, &tools.ffprobe],
        control,
        deadline: Instant::now() + Duration::from_secs(7200),
    };
    let prefix = format!("youtube-{id}");
    let url = format!("https://www.youtube.com/watch?v={id}");
    let tunnel = proxy::Tunnel::open(VIDEO_LIMIT + 16 * 1024 * 1024)?;
    let mut args: Vec<OsString> = ["-I", "-B"].map(OsString::from).to_vec();
    args.push(bundle.join("youtube/yt-dlp").into_os_string());
    args.extend(
        [
            "--ignore-config",
            "--no-plugin-dirs",
            "--no-cookies",
            "--no-cache-dir",
            "--no-playlist",
            "--no-js-runtimes",
            "--use-extractors",
            "youtube",
            "--match-filters",
            "!is_live",
            "--proxy",
            &tunnel.url,
            "--socket-timeout",
            "30",
            "--retries",
            "0",
            "--fragment-retries",
            "0",
            "--abort-on-unavailable-fragments",
            "--max-filesize",
            "512M",
            "--keep-video",
            "--ffmpeg-location",
        ]
        .map(OsString::from),
    );
    args.push(tools.ffmpeg.as_os_str().to_owned());
    args.extend(
        [
            "--merge-output-format",
            "mkv",
            "--write-subs",
            "--write-auto-subs",
            "--sub-langs",
            "en,zh,zh-Hans,zh-Hant",
            "--sub-format",
            "vtt",
            "--print",
            "after_move:%(.{id,title,description,uploader,width,height,filepath})j",
            "-o",
            &format!("{prefix}.%(ext)s"),
            "--",
            &url,
        ]
        .map(OsString::from),
    );
    let result = runner.run(&python, &args, Some(tunnel.address.port()));
    tunnel.check()?;
    drop(tunnel);

    let meta: Value = serde_json::from_slice(&result?)?;
    let video = meta["filepath"]
        .as_str()
        .and_then(|file| Path::new(file).file_name())
        .and_then(OsStr::to_str)
        .filter(|name| {
            ["mkv", "mp4", "webm"]
                .iter()
                .any(|ext| *name == format!("{prefix}.{ext}"))
        })
        .filter(|_| meta["id"] == id)
        .ok_or("YouTube 作品归属或视频格式未通过核验")?;
    checked_file(stage, video, VIDEO_LIMIT)?;
    let probe = runner.run(
        &tools.ffprobe,
        &[
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-show_entries",
            "stream=codec_type:format=duration",
            "-of",
            "json",
            video,
        ],
        None,
    )?;
    let probe: Value = serde_json::from_slice(&probe)?;
    let duration = probe["format"]["duration"]
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or("YouTube 视频缺少有效时长")?;
    if !["video", "audio"].iter().all(|kind| {
        probe["streams"]
            .as_array()
            .is_some_and(|streams| streams.iter().any(|stream| stream["codec_type"] == *kind))
    }) {
        return Err("YouTube 视频缺少可读取的画面或音轨".into());
    }

    let audio = format!("{prefix}.mp3");
    runner.run(
        &tools.ffmpeg,
        &[
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-n",
            "-i",
            video,
            "-vn",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "2",
            "-fs",
            &VIDEO_LIMIT.to_string(),
            &audio,
        ],
        None,
    )?;
    if checked_file(stage, &audio, VIDEO_LIMIT)? >= VIDEO_LIMIT - 8192 {
        return Err("YouTube 音频超过单文件大小限制".into());
    }

    let mut title = label(&meta["title"], 400);
    if title.is_empty() {
        title = "YouTube 视频".into();
    }
    let description = label(&meta["description"], 12_000);
    let author = label(&meta["uploader"], 120);
    let info = format!("{prefix}.json");
    let mut output = fs::File::create_new(stage.join(&info))?;
    output.write_all(&serde_json::to_vec_pretty(
        &json!({"id": id, "url": url, "title": title,
        "description": description, "author": author, "durationSeconds": duration,
        "width": meta["width"].as_u64(), "height": meta["height"].as_u64()}),
    )?)?;
    output.sync_all()?;

    let mut files = vec![video.into(), audio];
    for lang in CAPTIONS {
        let name = format!("{prefix}.{lang}.vtt");
        match fs::symlink_metadata(stage.join(&name)) {
            Ok(_) => {
                checked_file(stage, &name, 8 * 1024 * 1024)?;
                files.push(name);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    files.push(info);
    Ok(Download {
        title,
        description,
        author,
        files,
    })
}

struct Runner<'a> {
    stage: &'a Path,
    readable: [&'a Path; 3],
    control: &'a Control,
    deadline: Instant,
}

impl Runner<'_> {
    fn run(
        &self,
        executable: &Path,
        args: &[impl AsRef<OsStr>],
        port: Option<u16>,
    ) -> Result<Vec<u8>, Box<dyn Error>> {
        let writable = serde_json::to_string(self.stage)?;
        let mut outside = format!("(require-not (subpath {writable}))");
        for path in self.readable {
            outside.push_str(&format!(
                " (require-not (subpath {}))",
                serde_json::to_string(path)?
            ));
        }
        let mut policy = format!("(version 1) (allow default) (deny network-outbound)\n\
            (deny mach-lookup (global-name \"com.apple.mDNSResponder\") (global-name \"com.apple.pasteboard.1\") (global-name \"com.apple.securityd\"))\n\
            (deny file-write* (require-all (require-not (subpath {writable})) (require-not (literal \"/dev/null\"))))\n");
        for parent in ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"] {
            policy.push_str(&format!(
                "(deny file-read-data (require-all (subpath \"{parent}\") {outside}))\n"
            ));
        }
        if let Some(port) = port {
            policy.push_str(&format!(
                "(allow network-outbound (remote ip \"localhost:{port}\"))"
            ));
        }
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .args(["-p", &policy])
            .arg(executable)
            .args(args)
            .current_dir(self.stage)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "en_US.UTF-8")
            .env("HOME", self.stage)
            .env("TMPDIR", self.stage);
        unsafe {
            command.pre_exec(|| {
                let limit = libc::rlimit {
                    rlim_cur: VIDEO_LIMIT,
                    rlim_max: VIDEO_LIMIT,
                };
                if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let (data, status) =
            self.control
                .execute_until(command, b"", Some(self.deadline), |stdout| {
                    let mut data = Vec::new();
                    stdout
                        .take(256_001)
                        .read_to_end(&mut data)
                        .map_err(|_| "YouTube 下载结果不可读")?;
                    if data.len() > 256_000 {
                        return Err("YouTube 下载结果超出大小限制".into());
                    }
                    Ok((data, false))
                })?;
        if !status.success() {
            return Err("YouTube 未返回可完整保存的公开媒体".into());
        }
        Ok(data)
    }
}

fn checked_file(root: &Path, name: &str, limit: u64) -> Result<u64, Box<dyn Error>> {
    let path: PathBuf = root.join(name);
    let entry = fs::symlink_metadata(&path)?;
    if !entry.is_file() || !(12..=limit).contains(&entry.len()) || path.canonicalize()? != path {
        return Err("YouTube 下载文件超限或不属于本次任务".into());
    }
    Ok(entry.len())
}

fn label(value: &Value, limit: usize) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .filter(|ch| *ch != '\0')
        .take(limit)
        .collect()
}
