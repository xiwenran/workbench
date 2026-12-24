use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::error::Error;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub(crate) mod pages;
pub(crate) mod embed;

#[allow(dead_code)]
const CLOSING_MARKS: &str = "，。；：、！？…）》」』】〕〉”’％．.,;:!?)]}";

pub(crate) const MP4_COMPAT_FLAGS: [&str; 8] = [
    "-movie_timescale",
    "1000",
    "-use_editlist",
    "0",
    "-avoid_negative_ts",
    "make_zero",
    "-movflags",
    "+faststart",
];

pub(crate) struct Tools {
    pub(crate) ffmpeg: PathBuf,
    pub(crate) ffprobe: PathBuf,
}

impl Tools {
    pub(crate) fn load_from_paths(ffmpeg: PathBuf, ffprobe: PathBuf) -> Result<Self, String> {
        let ffmpeg = verify_system_executable(&ffmpeg, "系统视频编码工具 ffmpeg")?;
        let ffprobe = verify_system_executable(&ffprobe, "系统视频探测工具 ffprobe")?;
        Ok(Self { ffmpeg, ffprobe })
    }

    pub(crate) fn load(resources: &Path) -> Result<Self, Box<dyn Error>> {
        if let Ok(bundled) = Self::load_bundled(resources) {
            return Ok(bundled);
        }
        Self::find_system_tools().map_err(|err| err.into())
    }

    fn load_bundled(resources: &Path) -> Result<Self, Box<dyn Error>> {
        let resources = resources.canonicalize()?;
        let manifest: Value =
            serde_json::from_reader(File::open(resources.join("video/runtime-manifest.json"))?)?;
        let target = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => "darwin-arm64",
            ("windows", "x86_64") => "win32-x64",
            _ => return Err("此平台的视频资源尚未准备".into()),
        };
        if manifest["version"] != 1 || manifest["target"] != target || manifest["available"] != true
        {
            return Err("视频资源清单与当前系统不符".into());
        }
        let binary = |name: &str| -> Result<PathBuf, Box<dyn Error>> {
            let relative = if cfg!(windows) {
                format!("bin/{name}.exe")
            } else {
                format!("bin/{name}")
            };
            let path = resources.join(&relative);
            if !fs::symlink_metadata(&path)?.is_file()
                || path.canonicalize()? != path
                || manifest["files"][&relative].as_str() != Some(&digest(&path)?)
            {
                return Err(format!("视频依赖校验失败：{name}").into());
            }
            Ok(path)
        };
        Ok(Self {
            ffmpeg: binary("ffmpeg")?,
            ffprobe: binary("ffprobe")?,
        })
    }

    fn find_system_tools() -> Result<Self, String> {
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut push_dir = |dir: PathBuf| {
            if dir.is_absolute() && !dirs.iter().any(|d| d == &dir) {
                dirs.push(dir);
            }
        };
        #[cfg(not(windows))]
        {
            push_dir(PathBuf::from("/opt/homebrew/bin"));
            push_dir(PathBuf::from("/usr/local/bin"));
            push_dir(PathBuf::from("/usr/bin"));
        }
        #[cfg(windows)]
        {
            if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
                push_dir(PathBuf::from(&local_app).join("Microsoft\\WinGet\\Links"));
            }
            if let Ok(profile) = std::env::var("USERPROFILE") {
                push_dir(PathBuf::from(&profile).join("scoop\\shims"));
            }
            push_dir(PathBuf::from("C:\\ffmpeg\\bin"));
            push_dir(PathBuf::from("C:\\Program Files\\ffmpeg\\bin"));
        }
        if let Ok(path_var) = std::env::var("PATH") {
            for seg in std::env::split_paths(&path_var) {
                push_dir(seg);
            }
        }
        let exe_name = |base: &str| -> String {
            if cfg!(windows) {
                format!("{base}.exe")
            } else {
                base.to_owned()
            }
        };
        let find_one = |base: &str| -> Option<PathBuf> {
            let file_name = exe_name(base);
            dirs.iter()
                .map(|d| d.join(&file_name))
                .find(|candidate| candidate.is_file())
        };
        let (Some(ffmpeg), Some(ffprobe)) = (find_one("ffmpeg"), find_one("ffprobe")) else {
            return Err("未检测到视频处理工具 ffmpeg / ffprobe，请先在本机安装 FFmpeg 后重试".into());
        };
        Self::load_from_paths(ffmpeg, ffprobe)
    }

    fn probe(&self, input: &Path) -> Result<Probe, Box<dyn Error>> {
        let mut command = self.command(&self.ffprobe);
        command
            .args(["-show_format", "-show_streams", "-of", "json"])
            .arg(input);
        let data: Value = serde_json::from_slice(&run(command)?)?;
        let streams = data["streams"].as_array().ok_or("视频检查未返回媒体流")?;
        let has_stream = |kind: &str| {
            streams
                .iter()
                .any(|stream| stream["codec_type"].as_str() == Some(kind))
        };
        let duration = data["format"]["duration"]
            .as_str()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value > 0.0)
            .ok_or("媒体时长无效")?;
        Ok(Probe {
            duration,
            video: has_stream("video"),
            audio: has_stream("audio"),
        })
    }

    fn command(&self, tool: &Path) -> Command {
        let mut command = Command::new(tool);
        command
            .args(["-v", "error", "-protocol_whitelist", "file,pipe"])
            .stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        command
    }

    pub(crate) fn supports_videotoolbox(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            let mut command = Command::new(&self.ffmpeg);
            command
                .args(["-hide_banner", "-encoders"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            command
                .output()
                .ok()
                .filter(|out| out.status.success())
                .is_some_and(|out| {
                    String::from_utf8_lossy(&out.stdout).contains("h264_videotoolbox")
                })
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    pub(crate) fn configure_h264(
        command: &mut Command,
        use_videotoolbox: bool,
        width: u32,
        height: u32,
        crf: &str,
    ) {
        if use_videotoolbox {
            let max_dim = width.max(height);
            // 采用硬件质量模式（VBR -q:v）替代原 8M~20M 固定高码率，静止页面自动降码率、翻页动效保锐度，体积可降约 50%
            let quality = if max_dim >= 3000 {
                "58"
            } else if max_dim >= 1400 {
                "55"
            } else {
                "52"
            };
            command.args([
                "-c:v",
                "h264_videotoolbox",
                "-q:v",
                quality,
                "-allow_sw",
                "1",
                "-pix_fmt",
                "yuv420p",
            ]);
        } else {
            // Keep CPU usage modest (max 3 threads) so concurrent tools like Codex/agy stay responsive.
            command.args([
                "-threads",
                "3",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                crf,
                "-pix_fmt",
                "yuv420p",
            ]);
        }
    }
}

struct Probe {
    duration: f64,
    video: bool,
    audio: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct PublicationVideoInfo {
    pub(crate) duration: f64,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

pub(crate) struct PublicationVideoProbe(Tools);

impl PublicationVideoProbe {
    pub(crate) fn load(resources: &Path) -> Result<Self, &'static str> {
        Tools::load(resources).map(Self).map_err(|_| {
            #[cfg(target_os = "linux")]
            {
                "系统视频解析工具（/usr/bin/ffmpeg 或 /usr/bin/ffprobe）不可用"
            }
            #[cfg(not(target_os = "linux"))]
            {
                "未检测到视频解析工具（随包或系统 ffmpeg / ffprobe 不可用）"
            }
        })
    }

    pub(crate) fn check(&self, input: &Path) -> Result<PublicationVideoInfo, &'static str> {
        let mut command = self.0.command(&self.0.ffprobe);
        command
            .args([
                "-f",
                "mov",
                "-enable_drefs",
                "0",
                "-use_absolute_path",
                "0",
                "-show_entries",
                "format=duration:stream=codec_type,width,height:stream_tags=rotate:stream_side_data=rotation",
                "-of",
                "json",
            ])
            .arg(input);
        let data: Value = serde_json::from_slice(&run(command).map_err(|_| "视频附件无法解析")?)
            .map_err(|_| "视频附件无法解析")?;
        let video_stream = data["streams"]
            .as_array()
            .and_then(|streams| streams.iter().find(|stream| stream["codec_type"] == "video"));
        let duration = data["format"]["duration"]
            .as_str()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value > 0.0);
        match (video_stream, duration) {
            (Some(stream), Some(duration)) => {
                let raw_w = stream["width"].as_u64().and_then(|v| u32::try_from(v).ok()).filter(|&v| v > 0);
                let raw_h = stream["height"].as_u64().and_then(|v| u32::try_from(v).ok()).filter(|&v| v > 0);
                let rotated = stream["tags"]["rotate"]
                    .as_str()
                    .and_then(|v| v.parse::<i32>().ok())
                    .or_else(|| {
                        stream["side_data_list"]
                            .as_array()
                            .and_then(|list| list.iter().find_map(|item| item["rotation"].as_i64().map(|v| v as i32)))
                    })
                    .is_some_and(|deg| deg.abs() % 180 == 90);
                let (width, height) = match (raw_w, raw_h) {
                    (Some(w), Some(h)) if rotated => (h, w),
                    (Some(w), Some(h)) => (w, h),
                    _ => (1080, 1920),
                };
                Ok(PublicationVideoInfo {
                    duration,
                    width,
                    height,
                })
            }
            _ => Err("视频附件缺少有效视频轨道或时长"),
        }
    }

    pub(crate) fn extract_cover_jpeg(&self, input: &Path) -> Result<Vec<u8>, &'static str> {
        let mut command = self.0.command(&self.0.ffmpeg);
        command
            .args([
                "-f",
                "mov",
                "-enable_drefs",
                "0",
                "-use_absolute_path",
                "0",
                "-i",
            ])
            .arg(input)
            .args([
                "-frames:v",
                "1",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "-q:v",
                "2",
                "pipe:1",
            ]);
        let bytes = run(command).map_err(|_| "无法从视频提取默认封面")?;
        if bytes.is_empty() {
            return Err("无法从视频提取默认封面");
        }
        Ok(bytes)
    }

    pub(crate) fn compress_for_upload(
        &self,
        input: &Path,
        output: &Path,
    ) -> Result<PublicationVideoInfo, &'static str> {
        let mut command = self.0.command(&self.0.ffmpeg);
        command
            .args([
                "-f",
                "mov",
                "-enable_drefs",
                "0",
                "-use_absolute_path",
                "0",
                "-i",
            ])
            .arg(input)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-vf",
                "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'",
                "-threads",
                "2",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "24",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
            ])
            .args(MP4_COMPAT_FLAGS)
            .args([
                "-y",
                "-f",
                "mp4",
            ])
            .arg(output);
        run(command).map_err(|_| "视频上传前压缩失败")?;
        self.check(output)
    }
}

#[allow(dead_code)]
pub(crate) enum AudioAssetError {
    Runtime,
    Content,
}

#[allow(dead_code)]
pub(crate) fn validate_audio_asset(
    resources: &Path,
    input: &Path,
    format: &str,
) -> Result<f64, AudioAssetError> {
    let tools = Tools::load(resources).map_err(|_| AudioAssetError::Runtime)?;
    let duration = || -> Result<f64, Box<dyn Error>> {
        let mut output = tempfile::tempfile()?;
        let mut probe = tools.command(&tools.ffprobe);
        probe
            .args([
                "-f",
                format,
                "-select_streams",
                "a:0",
                "-show_entries",
                "format=duration:stream=codec_type",
                "-of",
                "json",
            ])
            .arg(input)
            .stdout(output.try_clone()?);
        wait_media(probe, 20)?;
        output.seek(SeekFrom::Start(0))?;
        let value: Value = serde_json::from_reader(output.take(1024 * 1024))?;
        if !value["streams"]
            .as_array()
            .is_some_and(|streams| streams.iter().any(|stream| stream["codec_type"] == "audio"))
        {
            return Err("音频文件缺少旁白流".into());
        }
        let duration = value["format"]["duration"]
            .as_str()
            .ok_or("音频没有时长")?
            .parse::<f64>()?;
        if !duration.is_finite() || duration <= 0.0 || duration > 3600.0 {
            return Err("音频时长超出范围".into());
        }
        let mut decode = tools.command(&tools.ffmpeg);
        decode
            .args(["-xerror", "-f", format, "-i"])
            .arg(input)
            .args(["-map", "0:a:0", "-f", "null", "-"])
            .stdout(Stdio::null());
        wait_media(decode, 30)?;
        Ok(duration)
    };
    duration().map_err(|_| AudioAssetError::Content)
}

fn wait_media(mut command: Command, timeout_seconds: u64) -> io::Result<()> {
    let mut child = command.stderr(Stdio::null()).spawn()?;
    let deadline = Instant::now() + Duration::from_secs(timeout_seconds);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err(io::Error::other("媒体检查未通过")),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
            outcome => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(outcome
                    .err()
                    .unwrap_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "媒体检查超时")));
            }
        }
    }
}

fn select_local_format(command:&mut Command,format:&str) {
    command.args(["-f", format]);
    if format=="mov" { command.args(["-enable_drefs","0","-use_absolute_path","0"]); }
}

pub(crate) fn prepare_rongjing_music(
    resources:&Path, input:&Path, format:&str, extract:Option<&Path>,
) -> Result<(f64,String),Box<dyn Error>> {
    let tools=Tools::load(resources)?;
    if let Some(output)=extract {
        let mut command=tools.command(&tools.ffmpeg);
        select_local_format(&mut command,format);
        command.arg("-i").arg(input).args(["-y","-xerror","-map","0:a:0","-vn","-sn","-dn",
            "-map_metadata","-1","-c:a","aac","-movflags","+faststart"]).arg(output).stdout(Stdio::null());
        wait_media(command,120).map_err(|_|"视频音轨提取失败或没有音轨")?;
    }
    let file=extract.unwrap_or(input);
    let format=if extract.is_some(){"mov"} else {format};
    let mut info=tempfile::tempfile()?;
    let mut probe=tools.command(&tools.ffprobe);
    select_local_format(&mut probe,format);
    probe.args(["-select_streams","a:0","-show_entries","format=duration:stream=codec_name,duration",
        "-of","json"]).arg(file).stdout(info.try_clone()?);
    wait_media(probe,20).map_err(|_|"无法读取音轨")?;
    info.seek(SeekFrom::Start(0))?;
    let value:Value=serde_json::from_reader(info.take(1024*1024))?;
    let codec=value["streams"][0]["codec_name"].as_str().filter(|codec|!codec.is_empty())
        .ok_or("文件没有音轨")?.to_owned();
    let duration=[&value["streams"][0]["duration"],&value["format"]["duration"]].into_iter()
        .filter_map(|duration|duration.as_str()?.parse::<f64>().ok()).find(|duration|duration.is_finite()&&*duration>0.0)
        .ok_or("音轨时长无效")?;
    if extract.is_none(){
        let mut decode=tools.command(&tools.ffmpeg);
        select_local_format(&mut decode,format);
        decode.args(["-xerror","-i"]).arg(file).args(["-map","0:a:0","-f","null","-"]).stdout(Stdio::null());
        wait_media(decode,120).map_err(|_|"音轨无法解码")?;
    }
    Ok((duration,codec))
}

#[allow(dead_code)]
struct Caption {
    start: f64,
    end: f64,
    text: String,
}

#[allow(dead_code)]
pub fn assemble_command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(resource), Some(manifest), Some(picture), Some(output), Some(fingerprint)) = (
        args.next(),
        args.next(),
        args.next(),
        args.next(),
        args.next(),
    ) else {
        return Err("用法：--assemble-video <资源目录> <视频清单> <已渲染画面> <新成品目录> <输入摘要> [预览秒数]".into());
    };
    let fingerprint = fingerprint
        .to_str()
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("视频输入摘要无效")?;
    let preview = args
        .next()
        .map(|value| {
            value
                .to_str()
                .and_then(|value| value.parse::<f64>().ok())
                .ok_or("预览时长无效")
        })
        .transpose()?;
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let tools = Tools::load(&PathBuf::from(resource))?;
    let manifest = PathBuf::from(manifest).canonicalize()?;
    let plan: Value = serde_json::from_reader(File::open(&manifest)?)?;
    let base = manifest.parent().ok_or("视频清单缺少项目目录")?;
    let picture = PathBuf::from(picture).canonicalize()?;
    let report = assemble(
        &tools,
        &plan,
        base,
        &picture,
        &PathBuf::from(output),
        fingerprint,
        preview,
    )?;
    println!("{}", serde_json::to_string(&report)?);
    Ok(())
}

#[allow(dead_code)]
fn assemble(
    tools: &Tools,
    plan: &Value,
    base: &Path,
    picture: &Path,
    destination: &Path,
    fingerprint: &str,
    preview: Option<f64>,
) -> Result<Value, Box<dyn Error>> {
    let fps = plan["fps"]
        .as_u64()
        .filter(|fps| (12..=60).contains(fps))
        .ok_or("视频帧率无效")?;
    let voice = local_media(base, &plan["voice"]["path"])?;
    let voice_info = tools.probe(&voice)?;
    if !voice_info.audio {
        return Err("旁白文件没有音频流".into());
    }
    let lead = optional_number(&plan["voice"]["lead"], 0.0, 0.0, 5.0)?;
    let tail = optional_number(&plan["voice"]["tail"], 0.0, 0.0, 5.0)?;
    let total = number(voice_info.duration, 0.01, 3600.0)? + lead + tail;
    let duration = preview
        .map(|preview| number(preview, 0.01, 600.0))
        .transpose()?
        .map_or(total, |preview| preview.min(total));
    let frame_count = (duration * fps as f64 - 1e-6).ceil() as u64;
    let rendered_duration = frame_count as f64 / fps as f64;
    if !tools.probe(picture)?.video {
        return Err("已渲染画面没有视频流".into());
    }
    let cues = captions(plan, total)?;
    let parent = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or("缺少视频输出上级目录")?
        .canonicalize()?;
    let destination = parent.join(destination.file_name().ok_or("视频输出目录无效")?);
    if fs::symlink_metadata(&destination).is_ok() {
        return Err("视频结果目录已存在".into());
    }
    let staging = tempfile::tempdir_in(&parent)?;
    let video = staging.path().join("film.mp4");
    let cover = staging.path().join("cover.png");
    let subtitle = staging.path().join("captions.srt");

    let mut command = tools.command(&tools.ffmpeg);
    command
        .arg("-i")
        .arg(picture)
        .args(["-protocol_whitelist", "file,pipe", "-i"])
        .arg(&voice);
    let filter = format!(
        "[1:a]adelay={}:all=1,apad,atrim=0:{rendered_duration}[voice]",
        (lead * 1000.0).round() as u32
    );
    let (filter, audio_mix) = if let Some(music) =
        plan.get("music").filter(|value| !value.is_null())
    {
        let music_file = local_media(base, &music["path"])?;
        let gain = optional_number(&music["gain"], 0.16, 0.0, 0.2)?;
        if music_file == voice || !tools.probe(&music_file)?.audio {
            return Err("背景音乐须使用与旁白不同的音频文件".into());
        }
        command
            .args([
                "-stream_loop",
                "-1",
                "-protocol_whitelist",
                "file,pipe",
                "-i",
            ])
            .arg(music_file);
        (format!("{filter};[voice]asplit=2[narration][duckkey];[2:a:0]volume={gain}[musicbed];[musicbed][duckkey]sidechaincompress=threshold=0.018:ratio=8:attack=15:release=300:detection=rms:mix=0.75[ducked];[narration][ducked]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]"), json!({"musicGain":gain,"ducking":"sidechain"}))
    } else {
        (format!("{filter};[voice]amix=inputs=1:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]"), json!({"mode":"provided-audio"}))
    };
    command
        .arg("-filter_complex")
        .arg(filter)
        .args([
            "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-t",
        ])
        .arg(rendered_duration.to_string())
        .args(MP4_COMPAT_FLAGS)
        .arg(&video);
    run(command)?;
    let result = tools.probe(&video)?;
    if !result.video || !result.audio || (result.duration - rendered_duration).abs() > 0.2 {
        return Err("成片缺少音画或时长不符".into());
    }
    let mut decode = tools.command(&tools.ffmpeg);
    decode
        .args(["-xerror", "-i"])
        .arg(&video)
        .args(["-f", "null", "-"]);
    run(decode)?;
    let mut cover_command = tools.command(&tools.ffmpeg);
    cover_command
        .arg("-i")
        .arg(&video)
        .args(["-frames:v", "1", "-update", "1"])
        .arg(&cover);
    run(cover_command)?;

    let srt = cues
        .iter()
        .filter(|cue| cue.start < duration)
        .enumerate()
        .map(|(index, cue)| {
            format!(
                "{}\n{} --> {}\n{}\n",
                index + 1,
                stamp(cue.start),
                stamp(cue.end.min(duration)),
                cue.text
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&subtitle, srt)?;
    let renderer = if plan["style"] == "MATERIAL" {
        "rust-material"
    } else {
        "rust-assembly"
    };
    let report = json!({"fingerprint":fingerprint,
        "result":{"videoPath":destination.join("film.mp4"),"coverPath":destination.join("cover.png"),"subtitlePath":destination.join("captions.srt"),"duration":result.duration,"cacheHit":false},
        "hashes":{"film.mp4":digest(&video)?,"cover.png":digest(&cover)?,"captions.srt":digest(&subtitle)?},
        "frames":frame_count,"fullDecode":"pass","narrationSpeed":"unchanged","audioMix":audio_mix,"humanReview":"required","renderer":renderer});
    fs::write(
        staging.path().join("report.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    publish_directory(&staging, &destination)?;
    Ok(report)
}

#[allow(dead_code)]
fn local_media(base: &Path, value: &Value) -> Result<PathBuf, Box<dyn Error>> {
    let value = value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or("缺少视频素材路径")?;
    let relative = Path::new(value);
    let base = dunce::canonicalize(base)?;
    let file = dunce::canonicalize(base.join(relative))?;
    if !file.starts_with(&base) || !file.is_file() {
        return Err("视频素材不属于当前项目目录".into());
    }
    Ok(file)
}

#[allow(dead_code)]
fn captions(plan: &Value, duration: f64) -> Result<Vec<Caption>, Box<dyn Error>> {
    let entries = plan["captions"]
        .as_array()
        .filter(|entries| !entries.is_empty())
        .ok_or("需要已对齐的字幕")?;
    let mut previous = 0.0;
    let mut captions = Vec::with_capacity(entries.len());
    for entry in entries {
        let start = number(
            entry["start"].as_f64().ok_or("字幕起点无效")?,
            previous,
            duration + 1e-6,
        )?;
        let end = number(
            entry["end"].as_f64().ok_or("字幕终点无效")?,
            start + 0.01,
            duration + 1e-6,
        )?;
        let text = entry["text"]
            .as_str()
            .filter(|text| text.encode_utf16().count() <= 240)
            .ok_or("字幕长度无效")?;
        let text = normalize_caption(text);
        if text.is_empty() || text.lines().count() > 2 {
            return Err("字幕需要正文且最多两行".into());
        }
        captions.push(Caption { start, end, text });
        previous = end;
    }
    Ok(captions)
}

#[allow(dead_code)]
fn normalize_caption(text: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    for raw in text.lines() {
        let mut line = raw.trim();
        while let Some(first) = line.chars().next() {
            let rest = &line[first.len_utf8()..];
            let decimal = matches!(first, '.' | '．')
                && rest
                    .chars()
                    .next()
                    .is_some_and(|char| char.is_ascii_digit());
            if !CLOSING_MARKS.contains(first) || decimal {
                break;
            }
            if let Some(previous) = lines.last_mut() {
                previous.push(first);
            }
            line = rest.trim_start();
        }
        if !line.is_empty() {
            lines.push(line.into());
        }
    }
    lines.join("\n")
}

#[allow(dead_code)]
fn stamp(seconds: f64) -> String {
    let ms = (seconds * 1000.0).round() as u64;
    format!(
        "{:02}:{:02}:{:02},{:03}",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

#[allow(dead_code)]
fn number(value: f64, minimum: f64, maximum: f64) -> Result<f64, Box<dyn Error>> {
    if value.is_finite() && (minimum..=maximum).contains(&value) {
        Ok(value)
    } else {
        Err("视频数值参数超出范围".into())
    }
}

#[allow(dead_code)]
fn optional_number(
    value: &Value,
    fallback: f64,
    minimum: f64,
    maximum: f64,
) -> Result<f64, Box<dyn Error>> {
    number(
        if value.is_null() {
            fallback
        } else {
            value.as_f64().ok_or("视频数值参数无效")?
        },
        minimum,
        maximum,
    )
}

fn run(mut command: Command) -> Result<Vec<u8>, Box<dyn Error>> {
    let output = command.output()?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    let start = output.stderr.len().saturating_sub(4000);
    Err(format!(
        "视频组件处理失败（{}）：{}",
        output.status,
        String::from_utf8_lossy(&output.stderr[start..]).trim()
    )
    .into())
}

fn digest(path: &Path) -> Result<String, io::Error> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

#[allow(dead_code)]
fn publish_directory(
    staging: &tempfile::TempDir,
    destination: &Path,
) -> Result<(), Box<dyn Error>> {
    fs::create_dir(destination)?;
    for file in ["film.mp4", "cover.png", "captions.srt", "report.json"] {
        fs::rename(staging.path().join(file), destination.join(file))?;
    }
    Ok(())
}

fn verify_system_executable(path: &Path, label: &str) -> Result<PathBuf, String> {
    let meta = fs::metadata(path).map_err(|_| format!("{label}不存在：{}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{label}不是常规文件：{}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!("{label}不可执行：{}", path.display()));
        }
    }
    Ok(path.to_path_buf())
}

#[cfg(target_os = "linux")]
pub(crate) fn verify_system_video_tools() -> Result<(PathBuf, PathBuf), String> {
    let tools = Tools::load_from_paths(
        PathBuf::from("/usr/bin/ffmpeg"),
        PathBuf::from("/usr/bin/ffprobe"),
    )?;
    Ok((tools.ffmpeg, tools.ffprobe))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_from_paths_validates_existence_and_executable_bits() {
        let dir = tempfile::tempdir().unwrap();
        let ffmpeg = dir.path().join("ffmpeg");
        let ffprobe = dir.path().join("ffprobe");

        assert!(Tools::load_from_paths(ffmpeg.clone(), ffprobe.clone()).is_err());

        fs::write(&ffmpeg, "#!/bin/sh\nexit 0\n").unwrap();
        fs::write(&ffprobe, "#!/bin/sh\nexit 0\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ffmpeg, fs::Permissions::from_mode(0o644)).unwrap();
            fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(Tools::load_from_paths(ffmpeg.clone(), ffprobe.clone()).is_err());

            fs::set_permissions(&ffmpeg, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(Tools::load_from_paths(ffmpeg.clone(), ffprobe.clone()).is_err());

            fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let loaded = Tools::load_from_paths(ffmpeg.clone(), ffprobe.clone()).unwrap();
        assert_eq!(loaded.ffmpeg, ffmpeg);
        assert_eq!(loaded.ffprobe, ffprobe);
    }
}
