use super::{select_local_format, Tools, MP4_COMPAT_FLAGS};
use crate::media::{self, Fit, Quad, Surface};
use image::{imageops, Rgb, RgbImage};
use serde_json::Value;
use std::{
    error::Error,
    io::{Read, Seek, SeekFrom},
    path::Path,
    process::Stdio,
    thread,
    time::Duration,
};

pub(crate) struct SourceInfo {
    pub(crate) index: u64,
    size: (u32, u32),
    duration: Option<f64>,
    audio: usize,
    audio_all_aac: bool,
}

pub(crate) fn format_for(extension: &str) -> Option<&'static str> {
    match extension {
        "mp4" | "mov" | "m4v" => Some("mov"),
        "mkv" | "webm" => Some("matroska"),
        "avi" => Some("avi"),
        _ => None,
    }
}

pub(crate) struct Worker(Tools);

impl Worker {
    pub(crate) fn load(resources: &Path) -> Result<Self, Box<dyn Error>> {
        Tools::load(resources).map(Self)
    }

    pub(crate) fn inspect(&self, input: &Path, format: &str) -> Result<SourceInfo, Box<dyn Error>> {
        let mut json = tempfile::tempfile()?;
        let mut command = self.0.command(&self.0.ffprobe);
        select_local_format(&mut command, format);
        command.args(["-show_entries","format=duration:stream=index,codec_type,codec_name,width,height:stream_disposition=attached_pic","-of","json"])
            .arg(input).stdout(json.try_clone()?);
        super::wait_media(command, 25).map_err(|_| "无法读取本地视频")?;
        json.rewind()?;
        let value: Value = serde_json::from_reader(json.take(1024 * 1024))?;
        let streams = value["streams"].as_array().ok_or("视频没有可用媒体流")?;
        let video = streams
            .iter()
            .find(|stream| {
                stream["codec_type"] == "video" && stream["disposition"]["attached_pic"] != 1
            })
            .ok_or("素材没有可用视频轨")?;
        let dimension = |key: &str| {
            video[key]
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or("原视频尺寸无效")
        };
        let size = (dimension("width")?, dimension("height")?);
        media::check_image_size(size.0, size.1)?;
        let index = video["index"].as_u64().ok_or("原视频轨编号无效")?;
        let duration = value["format"]["duration"]
            .as_str()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0);
        let audio_streams: Vec<_> = streams
            .iter()
            .filter(|stream| stream["codec_type"] == "audio")
            .collect();
        let audio = audio_streams.len();
        let audio_all_aac = audio > 0
            && audio_streams
                .iter()
                .all(|stream| stream["codec_name"].as_str() == Some("aac"));
        Ok(SourceInfo {
            index,
            size,
            duration,
            audio,
            audio_all_aac,
        })
    }

    pub(crate) fn encode(
        &self,
        source: &Path,
        format: &str,
        info: &SourceInfo,
        screen: &Screen,
        directory: &Path,
        output: &Path,
        active: impl Fn() -> Result<(), String>,
    ) -> Result<(), Box<dyn Error>> {
        active()?;
        let gain = directory.join("gain.png");
        let bias = directory.join("bias.png");
        screen.gain.save(&gain)?;
        screen.bias.save(&bias)?;
        let graph = screen.graph(info.index);
        let prefer_vt = self.0.supports_videotoolbox();
        if prefer_vt {
            match self.encode_with_codec(source, format, info, screen, &gain, &bias, &graph, output, &active, true) {
                Ok(()) => return Ok(()),
                Err(_) if active().is_ok() => {
                    let _ = std::fs::remove_file(output);
                }
                Err(error) => return Err(error),
            }
        }
        self.encode_with_codec(source, format, info, screen, &gain, &bias, &graph, output, &active, false)
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_with_codec(
        &self,
        source: &Path,
        format: &str,
        info: &SourceInfo,
        screen: &Screen,
        gain: &Path,
        bias: &Path,
        graph: &str,
        output: &Path,
        active: &impl Fn() -> Result<(), String>,
        use_videotoolbox: bool,
    ) -> Result<(), Box<dyn Error>> {
        active()?;
        let mut diagnostics = tempfile::tempfile()?;
        let mut command = self.0.command(&self.0.ffmpeg);
        select_local_format(&mut command, format);
        command.arg("-i").arg(source);
        for image in [gain, bias] {
            command
                .args(["-protocol_whitelist", "file,pipe", "-f", "image2", "-i"])
                .arg(image);
        }
        let (w, h) = screen.gain.dimensions();
        command
            .args(["-y", "-filter_complex_threads", "3", "-filter_complex"])
            .arg(graph)
            .args([
                "-map",
                "[scene]",
                "-map",
                "0:a?",
                "-c:a",
                if info.audio_all_aac { "copy" } else { "aac" },
            ]);
        Tools::configure_h264(&mut command, use_videotoolbox, w, h, "23");
        let mut child = command
            .args(["-fps_mode", "passthrough", "-map_metadata", "-1"])
            .args(MP4_COMPAT_FLAGS)
            .arg(output)
            .stdout(Stdio::null())
            .stderr(diagnostics.try_clone()?)
            .spawn()?;
        loop {
            if let Err(error) = active() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
            if let Some(status) = child.try_wait()? {
                if !status.success() {
                    diagnostics.seek(SeekFrom::Start(
                        diagnostics.metadata()?.len().saturating_sub(4096),
                    ))?;
                    let mut last = Vec::new();
                    diagnostics.take(4096).read_to_end(&mut last)?;
                    return Err(format!(
                        "视频套模板失败：{}",
                        String::from_utf8_lossy(&last).trim()
                    )
                    .into());
                }
                break;
            }
            thread::sleep(Duration::from_millis(60));
        }
        let measured = self.inspect(output, "mov")?;
        if measured.size != screen.gain.dimensions()
            || measured.audio != info.audio
            || info
                .duration
                .zip(measured.duration)
                .is_some_and(|(a, b)| (a - b).abs() > 0.6)
        {
            return Err("视频套模板成品的尺寸、音轨或时长与原任务不符".into());
        }
        Ok(())
    }
}

pub(crate) struct Screen {
    gain: RgbImage,
    bias: RgbImage,
    points: Quad,
}

impl Screen {
    pub(crate) fn new(
        background: RgbImage,
        mut points: Quad,
        fixed: Option<(u32, u32)>,
        max_width: u32,
        strength: u8,
    ) -> Result<Self, &'static str> {
        let original = background.dimensions();
        let (width, height) = fixed.unwrap_or(original);
        let (width, height) = if max_width == 0 {
            (width, height)
        } else {
            (
                max_width,
                (f64::from(max_width) * f64::from(height) / f64::from(width))
                    .round()
                    .max(1.0) as u32,
            )
        };
        let (width, height) = ((width & !1).max(2), (height & !1).max(2));
        media::check_image_size(width, height)?;
        for [x, y] in &mut points {
            *x *= f64::from(width) / f64::from(original.0);
            *y *= f64::from(height) / f64::from(original.1);
        }
        let points = media::order_points(points)?;
        let canvas = if (width, height) == original {
            background
        } else {
            imageops::resize(&background, width, height, imageops::FilterType::Lanczos3)
        };
        let reference = |value, background| {
            media::compose(
                RgbImage::from_pixel(2, 2, Rgb([value; 3])),
                background,
                points,
                Fit::Stretch,
                0,
                None,
                strength,
                Surface::Screen,
            )
        };
        let bias = reference(0, canvas.clone())?;
        let mut gain = reference(255, canvas)?;
        for (gain, bias) in gain.as_mut().iter_mut().zip(bias.as_raw()) {
            *gain = gain.saturating_sub(*bias);
        }
        Ok(Self { gain, bias, points })
    }

    fn graph(&self, stream: u64) -> String {
        let (w, h) = self.gain.dimensions();
        let [[x0, y0], [x1, y1], [x3, y3], [x2, y2]] = self.points;
        format!("[0:{stream}]scale={w}:{h}:flags=lanczos,setsar=1,format=gbrp,perspective=x0={x0:.6}:y0={y0:.6}:x1={x1:.6}:y1={y1:.6}:x2={x2:.6}:y2={y2:.6}:x3={x3:.6}:y3={y3:.6}:sense=destination[warp];[1:v:0]format=gbrp[gain];[2:v:0]format=gbrp[bias];[warp][gain]blend=all_mode=multiply:repeatlast=1[lit];[lit][bias]blend=all_mode=addition:repeatlast=1,format=yuv420p[scene]")
    }
}

#[cfg(test)]
#[test]
fn rongjing_video_template_keeps_background_outside_the_screen() {
    let bg = RgbImage::from_pixel(100, 80, Rgb([40, 70, 100]));
    let screen = Screen::new(
        bg,
        [[20.0, 20.0], [82.0, 17.0], [79.0, 60.0], [18.0, 63.0]],
        None,
        0,
        0,
    )
    .unwrap();
    assert_eq!(*screen.bias.get_pixel(0, 0), Rgb([40, 70, 100]));
    assert_eq!(*screen.gain.get_pixel(0, 0), Rgb([0, 0, 0]));
    assert!(screen
        .gain
        .get_pixel(48, 40)
        .0
        .into_iter()
        .all(|gain| gain >= 254));
    assert!(screen.graph(2).starts_with("[0:2]scale=100:80"));
}

#[cfg(test)]
#[test]
fn rongjing_video_embed_writes_standard_mp4_timescale_and_non_negative_audio_pts() {
    use std::path::PathBuf;

    let candidates = [
        (
            PathBuf::from("/Applications/工作台.app/Contents/Resources/bin/ffmpeg"),
            PathBuf::from("/Applications/工作台.app/Contents/Resources/bin/ffprobe"),
        ),
        (
            PathBuf::from("/opt/homebrew/bin/ffmpeg"),
            PathBuf::from("/opt/homebrew/bin/ffprobe"),
        ),
        (
            PathBuf::from("/usr/bin/ffmpeg"),
            PathBuf::from("/usr/bin/ffprobe"),
        ),
    ];
    let Some(tools) = candidates
        .into_iter()
        .find_map(|(ffmpeg, ffprobe)| Tools::load_from_paths(ffmpeg, ffprobe).ok())
    else {
        return;
    };

    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src.mp4");
    let out = dir.path().join("out.mp4");
    let status = std::process::Command::new(&tools.ffmpeg)
        .args([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=160x90:r=30:d=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
        ])
        .arg(&src)
        .status()
        .unwrap();
    assert!(status.success());

    let worker = Worker(tools);
    let info = worker.inspect(&src, "mov").unwrap();
    let bg = RgbImage::from_pixel(120, 160, Rgb([40, 70, 100]));
    let screen = Screen::new(
        bg,
        [[10.0, 20.0], [110.0, 20.0], [110.0, 140.0], [10.0, 140.0]],
        None,
        0,
        0,
    )
    .unwrap();
    worker
        .encode(&src, "mov", &info, &screen, dir.path(), &out, || Ok(()))
        .unwrap();

    let raw = std::fs::read(&out).unwrap();
    let moov = raw.windows(4).position(|w| w == b"moov").unwrap();
    let mdat = raw.windows(4).position(|w| w == b"mdat").unwrap();
    assert!(moov < mdat, "moov must precede mdat (+faststart)");
    assert!(
        raw.windows(4).position(|w| w == b"elst").is_none(),
        "output mp4 must not contain elst edit list"
    );
    let mvhd = raw.windows(4).position(|w| w == b"mvhd").unwrap();
    let version = raw[mvhd + 4];
    let ts_off = if version == 0 { mvhd + 16 } else { mvhd + 24 };
    let timescale = u32::from_be_bytes(raw[ts_off..ts_off + 4].try_into().unwrap());
    assert_eq!(timescale, 1000, "mvhd timescale must be 1000");

    let probe = std::process::Command::new(&worker.0.ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "packet=pts",
            "-read_intervals",
            "%+#2",
            "-of",
            "json",
        ])
        .arg(&out)
        .output()
        .unwrap();
    assert!(probe.status.success());
    let parsed: Value = serde_json::from_slice(&probe.stdout).unwrap();
    let first_pts = parsed["packets"][0]["pts"].as_i64().unwrap();
    assert!(
        first_pts >= 0,
        "first audio packet pts must be non-negative, got {first_pts}"
    );
}
