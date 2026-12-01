use super::*;
use image::{ImageDecoder, ImageReader, Limits, Rgb, RgbImage, RgbaImage};
use std::collections::BTreeMap;
use std::io::{BufReader, Write};
use std::sync::atomic::{AtomicBool, Ordering};

const WIDTH: u32 = 1920;
const HEIGHT: u32 = 1080;
const FPS: u64 = 30;
const FONT: &str = "vendor/video/fonts/NotoSansSC-Regular.ttf";
const RENDER_FORMAT: &str = "workbench-material/rust/1";

#[derive(Clone, Copy)]
struct Rect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

struct Scene {
    start: f64,
    end: f64,
    title: String,
    body: String,
    dark: bool,
    images: Vec<PathBuf>,
    focus: Option<[f64; 4]>,
}

pub(crate) fn supports(document: &Value) -> bool {
    document["template"] == "material"
        && document["ratio"] == "16:9"
        && document["shots"].as_array().is_some_and(|shots| {
            !shots.is_empty()
                && shots.iter().all(|shot| {
                    let layout = shot["material"]["layout"].as_str().unwrap_or("media");
                    matches!(layout, "media" | "focus" | "compare")
                        && (shot["material"]["transition"].is_null()
                            || shot["material"]["transition"]["type"] == "cut")
                })
        })
}

pub(crate) struct Inputs {
    tools: Tools,
    font: PathBuf,
    assets: BTreeMap<String, (PathBuf, String)>,
    checked: Vec<(PathBuf, String)>,
    pub fingerprint: String,
}

impl Inputs {
    pub(crate) fn load(
        resources: &Path,
        project: &Path,
        document: &Value,
    ) -> Result<Self, Box<dyn Error>> {
        if !supports(document) {
            return Err("当前只支持画面、局部聚焦和双图对照的动效讲解".into());
        }
        let tools = Tools::load(resources)?;
        let font = resources.join(FONT);
        let inventory: Value =
            serde_json::from_reader(File::open(resources.join("video/runtime-manifest.json"))?)?;
        let mut checked = Vec::new();
        let mut runtime = BTreeMap::new();
        for (key, path) in [
            ("ffmpeg", &tools.ffmpeg),
            ("ffprobe", &tools.ffprobe),
            (FONT, &font),
        ] {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("视频组件路径无效")?;
            let relative = if key == FONT {
                FONT.to_owned()
            } else {
                format!("bin/{name}")
            };
            let expected = inventory["files"][relative]
                .as_str()
                .ok_or("视频组件没有校验摘要")?;
            let path = dunce::canonicalize(path)?;
            if !fs::symlink_metadata(&path)?.is_file()
                || (key == FONT && path != font)
                || digest(&path)? != expected
            {
                return Err("视频组件校验失败".into());
            }
            checked.push((path, expected.to_owned()));
            runtime.insert(key, expected);
        }

        let mut required = vec![(&document["audioAssetId"], "audio")];
        if let Some(music) = document.get("music") {
            required.push((&music["assetId"], "audio"));
        }
        for shot in document["shots"].as_array().ok_or("分镜无效")? {
            required.push((&shot["imageAssetId"], "image"));
            if shot["material"]["layout"] == "compare" {
                required.push((&shot["material"]["compareAssetId"], "image"));
            }
        }
        let mut assets = BTreeMap::new();
        let mut material = BTreeMap::new();
        let mut kinds = BTreeMap::new();
        for (id, kind) in required {
            let id = id.as_str().ok_or("分镜或音轨尚未绑定素材")?;
            if let Some(previous) = kinds.insert(id, kind) {
                if previous != kind {
                    return Err("素材类型不符".into());
                }
                continue;
            }
            let entry = document["assets"]
                .as_array()
                .ok_or("项目缺少素材登记")?
                .iter()
                .find(|asset| asset["id"] == id && asset["kind"] == kind)
                .ok_or("素材不属于当前视频")?;
            let path = local_media(project, &entry["path"])?;
            let relative = entry["path"].as_str().ok_or("素材路径无效")?;
            let expected = entry["sha256"].as_str().ok_or("素材没有校验摘要")?;
            if path != project.join(relative)
                || !relative.starts_with("assets/")
                || digest(&path)? != expected
            {
                return Err("素材已变化，请重新导入".into());
            }
            checked.push((path.clone(), expected.to_owned()));
            assets.insert(id.to_owned(), (path, relative.to_owned()));
            material.insert(id, (relative, expected));
        }
        let data = json!({"renderer":RENDER_FORMAT,"runtime":runtime,"media":material,
            "title":document["title"],"template":document["template"],"ratio":document["ratio"],
            "voice":document["audioAssetId"],"music":document["music"],
            "captions":document["captions"],"shots":document["shots"]
        });
        let fingerprint = format!("{:x}", Sha256::digest(serde_json::to_vec(&data)?));
        Ok(Self {
            tools,
            font,
            assets,
            checked,
            fingerprint,
        })
    }

    fn get_asset(&self, id: &Value) -> Result<&(PathBuf, String), Box<dyn Error>> {
        let id = id.as_str().ok_or("分镜或音轨尚未绑定素材")?;
        self.assets.get(id).ok_or("素材不属于当前视频".into())
    }

    pub(crate) fn verify(&self) -> Result<(), Box<dyn Error>> {
        for (path, expected) in &self.checked {
            if dunce::canonicalize(path)? != *path || digest(path)? != *expected {
                return Err("生成视频期间素材或组件发生变化".into());
            }
        }
        Ok(())
    }
}

pub(crate) fn render(
    input: &Inputs,
    project: &Path,
    document: &Value,
    destination: &Path,
    full: bool,
    closing: &AtomicBool,
) -> Result<(), Box<dyn Error>> {
    let tools = &input.tools;
    let (voice, voice_path) = input.get_asset(&document["audioAssetId"])?;
    let audio = tools.probe(voice)?;
    if !audio.audio {
        return Err("旁白缺少音频流".into());
    }
    let duration = number(audio.duration, 0.01, 3600.0)?;
    let mut plan = json!({"style":"MATERIAL","fps":FPS,"voice":{"path":voice_path},"captions":document["captions"]});
    if let Some(music) = document.get("music") {
        let (_, path) = input.get_asset(&music["assetId"])?;
        plan["music"] = json!({"path":path,"gain":music["gain"]});
    }
    let cues = captions(&plan, duration)?;
    let mut scenes = Vec::new();
    let mut end = 0.0;
    for shot in document["shots"].as_array().ok_or("分镜无效")? {
        let start = end;
        end += number(
            shot["seconds"]
                .as_f64()
                .ok_or("请填齐按实际旁白对齐的分镜时长")?,
            0.001,
            600.0,
        )?;
        let visual = &shot["material"];
        let layout = visual["layout"].as_str().unwrap_or("media");
        let mut images = vec![input.get_asset(&shot["imageAssetId"])?.0.clone()];
        if layout == "compare" {
            images.push(input.get_asset(&visual["compareAssetId"])?.0.clone());
        }
        let focus = if layout == "focus" {
            let focus = &visual["focus"];
            let [Some(x), Some(y), Some(w), Some(h)] =
                ["x", "y", "w", "h"].map(|key| focus[key].as_f64())
            else {
                return Err("局部聚焦缺少有效区域".into());
            };
            if x < 0.0 || y < 0.0 || w <= 0.0 || h <= 0.0 || x + w > 1.0 || y + h > 1.0 {
                return Err("聚焦区域超出画面".into());
            }
            Some([x, y, w, h])
        } else {
            None
        };
        scenes.push(Scene {
            start,
            end,
            images,
            focus,
            dark: visual["theme"] == "dark",
            title: shot["title"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .or_else(|| document["title"].as_str())
                .unwrap_or_default()
                .to_owned(),
            body: visual["body"].as_str().unwrap_or_default().to_owned(),
        });
    }
    if (end - duration).abs() > 0.1 || scenes.last().is_none_or(|scene| scene.start >= duration) {
        return Err("分镜总时长与旁白不一致".into());
    }
    scenes.last_mut().expect("nonempty scenes").end = duration;
    let boundary = if full {
        duration
    } else {
        scenes
            .iter()
            .map(|scene| scene.end)
            .find(|end| (20.0..=60.0).contains(end))
            .or_else(|| {
                scenes
                    .iter()
                    .map(|scene| scene.end)
                    .take_while(|end| *end <= 60.0)
                    .last()
            })
            .unwrap_or(scenes[0].end)
    };
    let preview = if boundary < duration {
        Some(boundary)
    } else {
        None
    };
    let frames = frame_limit(boundary);
    let parent = destination.parent().ok_or("没有成片目录")?;
    let staging = tempfile::tempdir_in(parent)?;
    let folder = staging.path();
    let font = &input.font;
    let target = folder.join("font.ttf");
    if fs::hard_link(font, &target).is_err() {
        fs::copy(font, &target)?;
    }
    let filters = text_filters(folder, &scenes, &cues, boundary)?;
    let picture = folder.join("picture.mp4");
    encode(tools, folder, &picture, &filters, &scenes, frames, closing)?;
    if closing.load(Ordering::Acquire) {
        return Err("视频任务已停止".into());
    }
    assemble(
        tools,
        &plan,
        project,
        &picture,
        destination,
        &input.fingerprint,
        preview,
    )?;
    Ok(())
}

fn frame_limit(time: f64) -> usize {
    (time * FPS as f64 - 1e-6).ceil() as usize
}

fn text_filters(
    folder: &Path,
    scenes: &[Scene],
    cues: &[Caption],
    duration: f64,
) -> Result<String, Box<dyn Error>> {
    let mut filters = Vec::new();
    let mut add = |text: &str,
                   options: String,
                   start: f64,
                   end: f64|
     -> Result<(), Box<dyn Error>> {
        if text.is_empty() || start >= duration || frame_limit(end) <= frame_limit(start) {
            return Ok(());
        }
        let name = format!("text-{}.txt", filters.len());
        fs::write(folder.join(&name), text)?;
        filters.push(format!(
            "drawtext=fontfile=font.ttf:textfile={name}:expansion=none:{options}:enable='gte(n,{})*lt(n,{})'",
            frame_limit(start), frame_limit(end)
        ));
        Ok(())
    };
    for scene in scenes {
        let ink = if scene.dark { "0xf5f5f7" } else { "0x1d1d1f" };
        let sub = if scene.dark { "0xa5a8b7" } else { "0x6e6e73" };
        let (title_y, body_y, title_size) = if scene.images.len() == 2 {
            (70, 875, 70)
        } else {
            (55, 900, 66)
        };
        let size = title_size.min(1680 / scene.title.chars().count().max(1));
        add(
            &scene.title,
            format!(
                "x=120:y={title_y}:fontsize={}:fontcolor={ink}",
                size.max(28)
            ),
            scene.start,
            scene.end,
        )?;
        add(
            &scene.body,
            format!("x=120:y={body_y}:fontsize=25:fontcolor={sub}"),
            scene.start,
            scene.end,
        )?;
    }
    for cue in cues {
        let text = wrap_caption(&cue.text)?;
        add(&text, "x=(w-tw)/2:y=h-72-th:fontsize=40:line_spacing=9:fontcolor=white:box=1:boxborderw=10:boxcolor=0x202229@0.66".into(),
            cue.start, cue.end.min(duration))?;
    }
    fs::write(folder.join("filters.txt"), filters.join(","))?;
    Ok("filters.txt".into())
}

fn wrap_caption(text: &str) -> Result<String, Box<dyn Error>> {
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let mut line = String::new();
        let mut width = 0;
        for c in paragraph.chars() {
            let advance = if c.is_ascii() { 24 } else { 40 };
            if width + advance > 1640 && !CLOSING_MARKS.contains(c) {
                lines.push(line.trim_end().to_owned());
                width = 0;
                line.clear();
            }
            width += advance;
            line.push(c);
        }
        lines.push(line.trim().to_owned());
    }
    if lines.len() > 2 {
        return Err("字幕超过两行，请先拆句".into());
    }
    Ok(lines.join("\n"))
}

fn load_image(path: &Path) -> Result<RgbaImage, Box<dyn Error>> {
    let mut reader = ImageReader::new(BufReader::new(File::open(path)?)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(320 * 1024 * 1024);
    limits.max_image_width = Some(40_000);
    limits.max_image_height = Some(40_000);
    reader.limits(limits);
    let decoder = reader.into_decoder()?;
    let (w, h) = decoder.dimensions();
    if u64::from(w) * u64::from(h) > 40_000_000 {
        return Err("分镜图片超过可处理尺寸".into());
    }
    Ok(image::DynamicImage::from_decoder(decoder)?.into_rgba8())
}

fn encode(
    tools: &Tools,
    directory: &Path,
    output: &Path,
    filters: &str,
    scenes: &[Scene],
    frames: usize,
    closing: &AtomicBool,
) -> Result<(), Box<dyn Error>> {
    let diagnostics = tempfile::tempfile()?;
    let mut command = tools.command(&tools.ffmpeg);
    let mut child = command
        .current_dir(directory)
        .args([
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            "1920x1080",
            "-framerate",
            "30",
            "-i",
            "pipe:0",
            "-/filter:v",
            filters,
            "-an",
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
        ])
        .arg(output)
        .stdin(Stdio::piped())
        .stderr(diagnostics.try_clone()?)
        .spawn()?;
    let mut input = child.stdin.take().ok_or("视频编码输入不可用")?;
    let mut compose = || -> Result<(), Box<dyn Error>> {
        let mut frame = RgbImage::new(WIDTH, HEIGHT);
        let mut written = 0;
        for scene in scenes {
            let end = frame_limit(scene.end).min(frames);
            if written >= end {
                continue;
            }
            let images = scene
                .images
                .iter()
                .map(|image| load_image(image))
                .collect::<Result<Vec<_>, _>>()?;
            let mut last_progress = None;
            while written < end {
                if closing.load(Ordering::Acquire) {
                    return Err("视频任务已停止".into());
                }
                let sec = written as f64 / FPS as f64 - scene.start;
                let x = ((sec - 0.2) / 1.25).clamp(0.0, 1.0);
                let focus = if x < 0.5 {
                    4.0 * x.powi(3)
                } else {
                    1.0 - (-2.0 * x + 2.0).powi(3) / 2.0
                };
                let progress = if scene.focus.is_some() { focus } else { 0.0 };
                if last_progress != Some(progress) {
                    compose_frame(&mut frame, scene, &images, progress);
                    last_progress = Some(progress);
                }
                input.write_all(frame.as_raw())?;
                written += 1;
            }
            if written == frames {
                return Ok(());
            }
        }
        Err("分镜时长不足，无法生成短样".into())
    };
    let result = compose();
    drop(input);
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    let mut details = diagnostics;
    let start = details.metadata()?.len().saturating_sub(4096);
    details.seek(SeekFrom::Start(start))?;
    let mut message = String::new();
    details.read_to_string(&mut message)?;
    if !message.trim().is_empty() && !status.success() {
        return Err(format!("动效画面编码失败：{}", message.trim()).into());
    }
    result?;
    if !status.success() {
        return Err("动效画面编码失败".into());
    }
    Ok(())
}

fn compose_frame(frame: &mut RgbImage, scene: &Scene, images: &[RgbaImage], progress: f64) {
    let background = if scene.dark {
        [6, 7, 11]
    } else {
        [245, 245, 247]
    };
    frame
        .pixels_mut()
        .for_each(|pixel| *pixel = Rgb(background));
    let panels = [
        Rect {
            x: 120,
            y: 240,
            w: 810,
            h: 600,
        },
        Rect {
            x: 990,
            y: 240,
            w: 810,
            h: 600,
        },
    ];
    if images.len() == 2 {
        for (image, area) in images.iter().zip(panels) {
            picture(frame, area, image, None, 0.0);
        }
    } else {
        let area = Rect {
            x: 120,
            y: 180,
            w: 1680,
            h: 700,
        };
        picture(frame, area, &images[0], scene.focus, progress);
    }
}

fn picture(
    frame: &mut RgbImage,
    area: Rect,
    image: &RgbaImage,
    focus: Option<[f64; 4]>,
    progress: f64,
) {
    let (w, h) = (f64::from(area.w), f64::from(area.h));
    let (mw, mh) = (f64::from(image.width()), f64::from(image.height()));
    let fit = (w / mw).min(h / mh);
    let (left, top) = ((w - mw * fit) / 2.0, (h - mh * fit) / 2.0);
    let (scale, left, top) = if let Some([x, y, w_relative, h_relative]) = focus {
        let target = (w / (w_relative * mw)).min(h / (h_relative * mh));
        let mix = |a, b| a + (b - a) * progress;
        (
            mix(fit, target),
            mix(left, w / 2.0 - (x + w_relative / 2.0) * mw * target),
            mix(top, h / 2.0 - (y + h_relative / 2.0) * mh * target),
        )
    } else {
        (fit, left, top)
    };
    for y in 0..area.h {
        let edge_y = (y + 1).min(area.h - y);
        let sy = (f64::from(y) + 0.5 - top) / scale;
        for x in 0..area.w {
            let edge_x = (x + 1).min(area.w - x);
            if edge_x < 22
                && edge_y < 22
                && (22 - edge_x).pow(2) + (22 - edge_y).pow(2) > 22u32.pow(2)
            {
                continue;
            }
            let sx = (f64::from(x) + 0.5 - left) / scale;
            let mut rgb = [255; 3];
            if sx >= 0.0 && sy >= 0.0 && sx < mw && sy < mh {
                let [r, g, b, a] = image.get_pixel(sx as u32, sy as u32).0;
                for (destination, source) in rgb.iter_mut().zip([r, g, b]) {
                    *destination =
                        ((u16::from(source) * u16::from(a) + 255 * (255 - u16::from(a)) + 127)
                            / 255) as u8;
                }
            }
            frame.put_pixel(area.x + x, area.y + y, Rgb(rgb));
        }
    }
}
