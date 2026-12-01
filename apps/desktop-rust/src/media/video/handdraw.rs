//! Composes clean-outline handdraw assets prepared from an existing project.
//! Stroke maps store five little-endian f32 values per pixel in row order:
//! ink time, first paint time, full paint time, first paint coverage, outline alpha.

use super::{local_media, number, Tools};
use image::{ImageFormat, ImageReader, Limits, RgbaImage};
use serde::Deserialize;
use serde_json::json;
use std::error::Error;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

#[derive(Deserialize)]
struct Plan {
    version: u32,
    duration: f64,
    fps: u32,
    paper: String,
    hand: String,
    scenes: Vec<SceneSpec>,
    sprites: Vec<SpriteSpec>,
}

#[derive(Deserialize)]
struct SceneSpec {
    start: f64,
    end: f64,
    scene_end: f64,
    x: i32,
    y: i32,
    image: String,
    maps: String,
    hand_points: Vec<[i32; 2]>,
}

#[derive(Deserialize)]
struct SpriteSpec {
    start: f64,
    end: f64,
    x: i32,
    y: i32,
    image: String,
}

struct Scene {
    spec: SceneSpec,
    first_frame: usize,
    artwork: RgbaImage,
    pixels: Vec<StrokePixel>,
}

struct StrokePixel {
    ink: f32,
    marker: f32,
    fill: f32,
    coverage: f32,
    outline: f32,
}

impl StrokePixel {
    fn read(input: &mut impl Read) -> io::Result<Self> {
        let mut read_float = || {
            let mut bytes = [0; 4];
            input.read_exact(&mut bytes)?;
            Ok::<_, io::Error>(f32::from_le_bytes(bytes))
        };
        let pixel = Self {
            ink: read_float()?,
            marker: read_float()?,
            fill: read_float()?,
            coverage: read_float()?,
            outline: read_float()?,
        };
        let valid_time = |value: f32| (0.0..=1.0).contains(&value) || value == f32::INFINITY;
        if ![pixel.ink, pixel.marker, pixel.fill]
            .into_iter()
            .all(valid_time)
            || !(0.0..=1.0).contains(&pixel.coverage)
            || !(0.0..=1.0).contains(&pixel.outline)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "手绘笔划图数值无效",
            ));
        }
        Ok(pixel)
    }

    fn reveal(&self, original: [u8; 4], progress: f32, settle: f64) -> [u8; 4] {
        let paint = if progress >= self.fill {
            1.0
        } else if progress >= self.marker {
            self.coverage
        } else {
            0.0
        };
        let mut result = original;
        result[3] = (paint * f32::from(original[3])).round_ties_even() as u8;
        let ink = ((progress - self.ink) * 250.0).clamp(0.0, 1.0) * self.outline;
        alpha_over(
            &mut result,
            [48, 52, 50, (255.0 * ink).round_ties_even() as u8],
        );
        for channel in 0..4 {
            result[channel] = (f64::from(result[channel])
                + (f64::from(original[channel]) - f64::from(result[channel])) * settle)
                as u8;
        }
        result
    }
}

struct Composition {
    plan: Plan,
    paper: RgbaImage,
    hand: RgbaImage,
    scenes: Vec<Scene>,
    sprites: Vec<RgbaImage>,
}

impl Composition {
    fn load(manifest: &Path) -> Result<Self, Box<dyn Error>> {
        let manifest = manifest.canonicalize()?;
        let base = manifest.parent().ok_or("手绘素材目录无效")?;
        let input = File::open(&manifest)?;
        if !input.metadata()?.is_file() || input.metadata()?.len() > 4 * 1024 * 1024 {
            return Err("手绘清单大小无效".into());
        }
        let mut plan: Plan = serde_json::from_reader(BufReader::new(input))?;
        number(plan.duration, 0.01, 3600.0)?;
        if plan.version != 1
            || !(12..=60).contains(&plan.fps)
            || plan.scenes.is_empty()
            || plan.scenes.len() > 100
            || plan.sprites.len() > 1024
        {
            return Err("手绘时间线配置无效".into());
        }
        let mut pixels_left: u32 = 24_000_000;
        let mut read_image = |name: &str| -> Result<RgbaImage, Box<dyn Error>> {
            let mut reader = ImageReader::open(local_media(base, &json!(name))?)?;
            reader.set_format(ImageFormat::Png);
            let mut limits = Limits::default();
            limits.max_image_width = Some(4096);
            limits.max_image_height = Some(4096);
            limits.max_alloc = Some(u64::from(pixels_left) * 4);
            reader.limits(limits);
            let image = reader.decode()?.into_rgba8();
            pixels_left = pixels_left
                .checked_sub(image.width() * image.height())
                .ok_or("手绘素材像素数超限")?;
            Ok(image)
        };
        let paper = read_image(&plan.paper)?;
        if paper.width() % 2 != 0
            || paper.height() % 2 != 0
            || paper.pixels().any(|p| p.0[3] != 255)
        {
            return Err("手绘画布必须为偶数尺寸的实色底图".into());
        }
        let hand = read_image(&plan.hand)?;
        let mut scenes = Vec::new();
        let mut previous_end = 0.0;
        for spec in std::mem::take(&mut plan.scenes) {
            if spec.start < previous_end
                || spec.start >= spec.end
                || spec.end > spec.scene_end
                || spec.scene_end > plan.duration
            {
                return Err("手绘场景时间重叠或超出画布时长".into());
            }
            let first_frame = frame_limit(spec.start, plan.fps);
            if spec.hand_points.len() != frame_limit(spec.end, plan.fps) - first_frame {
                return Err("手绘笔尖轨迹与帧数不符".into());
            }
            let artwork = read_image(&spec.image)?;
            let input = File::open(local_media(base, &json!(spec.maps))?)?;
            let count = artwork.width() as usize * artwork.height() as usize;
            if input.metadata()?.len() != (count * 20) as u64 {
                return Err("手绘笔划图与原图尺寸不符".into());
            }
            let mut input = BufReader::new(input);
            let pixels = (0..count)
                .map(|_| StrokePixel::read(&mut input))
                .collect::<io::Result<Vec<_>>>()?;
            previous_end = spec.scene_end;
            scenes.push(Scene {
                spec,
                first_frame,
                artwork,
                pixels,
            });
        }
        let mut sprites = Vec::new();
        for sprite in &plan.sprites {
            if sprite.start < 0.0 || sprite.start >= sprite.end || sprite.end > plan.duration {
                return Err("手绘文字时间超出范围".into());
            }
            sprites.push(read_image(&sprite.image)?);
        }
        Ok(Self {
            plan,
            paper,
            hand,
            scenes,
            sprites,
        })
    }

    fn render_frame(&self, index: usize, frame: &mut RgbaImage) {
        frame.as_mut().copy_from_slice(self.paper.as_raw());
        let time = index as f64 / f64::from(self.plan.fps);
        if let Some(scene) = self
            .scenes
            .iter()
            .find(|scene| time >= scene.spec.start && time < scene.spec.scene_end)
        {
            let spec = &scene.spec;
            let progress = (time - spec.start) / (spec.end - spec.start);
            let settle = ((progress - 0.82) / 0.18).clamp(0.0, 1.0);
            overlay(
                frame,
                &scene.artwork,
                spec.x,
                spec.y,
                |pixel, original, _| {
                    if time >= spec.end {
                        original
                    } else {
                        scene.pixels[pixel].reveal(original, progress as f32, settle)
                    }
                },
            );
            if let Some([x, y]) = index
                .checked_sub(scene.first_frame)
                .and_then(|index| spec.hand_points.get(index))
            {
                let height = f64::from(frame.height());
                let exit = ((1.0 - progress) / 0.06).clamp(0.0, 1.0);
                overlay(frame, &self.hand, *x, *y, |_, mut rgba, row| {
                    let fade = ((height * 0.81 - f64::from(row)) / (height * 0.04)).clamp(0.0, 1.0);
                    rgba[3] = (f64::from(rgba[3]) * fade * exit) as u8;
                    rgba
                });
            }
        }
        for (sprite, image) in self.plan.sprites.iter().zip(&self.sprites) {
            if time >= sprite.start && time < sprite.end {
                overlay(frame, image, sprite.x, sprite.y, |_, rgba, _| rgba);
            }
        }
    }
}

fn overlay(
    frame: &mut RgbaImage,
    image: &RgbaImage,
    left: i32,
    top: i32,
    mut transform: impl FnMut(usize, [u8; 4], u32) -> [u8; 4],
) {
    let left = i64::from(left);
    let top = i64::from(top);
    let right = (i64::from(frame.width()) - left).min(i64::from(image.width()));
    let bottom = (i64::from(frame.height()) - top).min(i64::from(image.height()));
    for y in (-top).max(0)..bottom {
        let row = (top + y) as u32;
        for x in (-left).max(0)..right {
            let pixel = y as usize * image.width() as usize + x as usize;
            let source = transform(pixel, image.get_pixel(x as u32, y as u32).0, row);
            alpha_over(&mut frame.get_pixel_mut((left + x) as u32, row).0, source);
        }
    }
}

fn alpha_over(bottom: &mut [u8; 4], top: [u8; 4]) {
    match top[3] {
        0 => return,
        255 => {
            *bottom = top;
            return;
        }
        _ => {}
    }
    let front = u32::from(top[3]) * 255;
    let back = u32::from(bottom[3]) * (255 - u32::from(top[3]));
    let total = front + back;
    for channel in 0..3 {
        bottom[channel] =
            ((u32::from(top[channel]) * front + u32::from(bottom[channel]) * back + total / 2)
                / total) as u8;
    }
    bottom[3] = ((total + 127) / 255) as u8;
}

fn frame_limit(seconds: f64, fps: u32) -> usize {
    (seconds * f64::from(fps) - 1e-6).ceil() as usize
}

pub fn render_command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(resources), Some(manifest), Some(output), None) =
        (args.next(), args.next(), args.next(), args.next())
    else {
        return Err("用法：--render-handdraw <资源目录> <手绘合成清单> <新画面文件>".into());
    };
    let tools = Tools::load(&PathBuf::from(resources))?;
    let composition = Composition::load(&PathBuf::from(manifest))?;
    let output = PathBuf::from(output);
    let parent = fs::canonicalize(output.parent().ok_or("缺少手绘输出目录")?)?;
    let output = parent.join(output.file_name().ok_or("手绘输出文件名无效")?);
    if fs::symlink_metadata(&output).is_ok() {
        return Err("手绘画面文件已存在".into());
    }
    let staging = tempfile::NamedTempFile::new_in(parent)?;
    let mut diagnostics = tempfile::tempfile()?;
    let mut command = tools.command(&tools.ffmpeg);
    let size = format!(
        "{}x{}",
        composition.paper.width(),
        composition.paper.height()
    );
    let fps = composition.plan.fps;
    let frames = frame_limit(composition.plan.duration, fps);
    let mut frame = composition.paper.clone();
    let mut rgb = vec![0; frame.width() as usize * frame.height() as usize * 3];
    let mut encoder = command
        .args(["-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s"])
        .arg(&size)
        .arg("-r")
        .arg(fps.to_string())
        .args([
            "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "20", "-pix_fmt",
            "yuv420p", "-f", "mp4",
        ])
        .arg(staging.path())
        .stdin(Stdio::piped())
        .stderr(diagnostics.try_clone()?)
        .spawn()?;
    let mut input = encoder.stdin.take().expect("piped ffmpeg stdin");
    let streamed = (0..frames).try_for_each(|index| {
        composition.render_frame(index, &mut frame);
        for (source, dest) in frame.as_raw().chunks_exact(4).zip(rgb.chunks_exact_mut(3)) {
            dest.copy_from_slice(&source[..3]);
        }
        input.write_all(&rgb)
    });
    drop(input);
    let status = encoder.wait()?;
    if !status.success() {
        let start = diagnostics.metadata()?.len().saturating_sub(4000);
        diagnostics.seek(SeekFrom::Start(start))?;
        let mut message = Vec::new();
        diagnostics.read_to_end(&mut message)?;
        return Err(format!(
            "手绘画面编码失败：{}",
            String::from_utf8_lossy(&message).trim()
        )
        .into());
    }
    streamed?;
    let probe = tools.probe(staging.path())?;
    if !probe.video || (probe.duration - frames as f64 / f64::from(fps)).abs() > 0.01 {
        return Err("手绘画面时长不符".into());
    }
    staging.persist_noclobber(output)?;
    println!("{}", json!({"dimensions":size,"fps":fps,"frames":frames}));
    Ok(())
}
