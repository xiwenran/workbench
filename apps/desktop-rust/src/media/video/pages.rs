use super::{select_local_format, Tools};
#[cfg(target_os = "macos")]
mod core_image;
use crate::media::{check_image_size, perspective, sample_bilinear, transform_point};
use image::{imageops, Rgb, RgbImage};
use std::{
    error::Error,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    process::Stdio,
    thread,
    time::Duration,
};

pub(crate) struct Timeline {
    pub(crate) hold: f64,
    pub(crate) turn: f64,
    pub(crate) fps: u32,
    pub(crate) mirror: bool,
}

impl Timeline {
    fn frames(&self, pages: usize) -> (usize, usize, usize) {
        let hold = (self.hold * f64::from(self.fps)).round_ties_even().max(1.0) as usize;
        let turn = (self.turn * f64::from(self.fps)).round_ties_even().max(1.0) as usize;
        (hold, turn, pages * hold + pages.saturating_sub(1) * turn)
    }
}

pub(crate) struct Encoder(Tools);

pub(crate) struct Soundtrack<'a> {
    pub(crate) path: &'a Path,
    pub(crate) format: &'static str,
    pub(crate) volume: u8,
}

impl Encoder {
    pub(crate) fn load(resources: &Path) -> Result<Self, Box<dyn Error>> {
        Tools::load(resources).map(Self)
    }

    pub(crate) fn render(
        &self,
        output: &Path,
        count: usize,
        timeline: &Timeline,
        music: Option<Soundtrack<'_>>,
        mut page: impl FnMut(usize) -> Result<RgbImage, String>,
        active: impl Fn() -> Result<(), String>,
    ) -> Result<&'static str, Box<dyn Error>> {
        if count == 0 {
            return Err("请选择翻页图片".into());
        }
        active()?;
        let prefer_vt = self.0.supports_videotoolbox();
        if prefer_vt {
            match self.render_with_codec(output, count, timeline, music.as_ref(), &mut page, &active, true) {
                Ok(effect) => return Ok(effect),
                Err(_) if active().is_ok() => {
                    let _ = std::fs::remove_file(output);
                }
                Err(error) => return Err(error),
            }
        }
        self.render_with_codec(output, count, timeline, music.as_ref(), &mut page, &active, false)
    }

    fn render_with_codec(
        &self,
        output: &Path,
        count: usize,
        timeline: &Timeline,
        music: Option<&Soundtrack<'_>>,
        page: &mut impl FnMut(usize) -> Result<RgbImage, String>,
        active: &impl Fn() -> Result<(), String>,
        use_videotoolbox: bool,
    ) -> Result<&'static str, Box<dyn Error>> {
        active()?;
        let mut current = page(0)?;
        let (w, h) = (
            (current.width() & !1).max(2),
            (current.height() & !1).max(2),
        );
        check_image_size(w, h)?;
        let size = format!("{w}x{h}");
        let fps = timeline.fps.to_string();
        let (hold, turn, total) = timeline.frames(count);
        let timings = total.to_string();
        let mut diagnostics = tempfile::tempfile()?;
        let wanted = total as f64 / f64::from(timeline.fps);
        let mut command = self.0.command(&self.0.ffmpeg);
        command.args([
            "-y",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            &size,
            "-framerate",
            &fps,
            "-i",
            "pipe:0",
        ]);
        if let Some(track) = music {
            command.args(["-stream_loop", "-1", "-protocol_whitelist", "file,pipe"]);
            select_local_format(&mut command, track.format);
            command
                .arg("-i")
                .arg(track.path)
                .args([
                    "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-af",
                ])
                .arg(format!("volume={:.2}", f64::from(track.volume) / 100.0))
                .arg("-t")
                .arg(format!("{wanted:.9}"));
        } else {
            command.arg("-an");
        }
        Tools::configure_h264(&mut command, use_videotoolbox, w, h, "20");
        let mut child = command
            .args([
                "-frames:v",
                &timings,
                "-movflags",
                "+faststart",
            ])
            .arg(output)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(diagnostics.try_clone()?)
            .spawn()?;
        let rendered = (|| -> Result<&'static str, Box<dyn Error>> {
            let mut input = child.stdin.take().ok_or("翻页视频编码输入不可用")?;
            current = fit_page(current, (w, h));
            let steps = turn.min(8);
            #[cfg(target_os = "macos")]
            let curl = if count > 1 && steps > 1 {
                core_image::Curl::new()
            } else {
                None
            };
            let mut used_core = false;
            let mut used_flat = false;
            for index in 0..count {
                for _ in 0..hold {
                    active()?;
                    input.write_all(current.as_raw())?;
                }
                if index + 1 == count {
                    break;
                }
                active()?;
                let following = fit_page(page(index + 1)?, (w, h));
                #[cfg(target_os = "macos")]
                let mut pair = curl
                    .as_ref()
                    .and_then(|curl| curl.pair(&current, &following, timeline.mirror));
                let mut previous = 0;
                let mut frame = RgbImage::new(w, h);
                for i in 1..=turn {
                    active()?;
                    let step = (i * steps).div_ceil(turn);
                    if step == steps {
                        input.write_all(following.as_raw())?;
                    } else {
                        if step != previous {
                            let progress = step as f64 / steps as f64;
                            #[cfg(target_os = "macos")]
                            let rolled =
                                pair.as_mut()
                                    .zip(curl.as_ref())
                                    .is_some_and(|(pair, curl)| {
                                        pair.render(curl, &following, &mut frame, progress)
                                    });
                            #[cfg(not(target_os = "macos"))]
                            let rolled = false;
                            if rolled {
                                used_core = true;
                            } else {
                                turn_frame(
                                    &current,
                                    &following,
                                    &mut frame,
                                    progress,
                                    timeline.mirror,
                                )?;
                                used_flat = true;
                            }
                            previous = step;
                        }
                        input.write_all(frame.as_raw())?;
                    }
                }
                current = following;
            }
            Ok(match (used_core, used_flat, use_videotoolbox) {
                (true, false, true) => "core-image+videotoolbox",
                (true, false, false) => "core-image+libx264",
                (false, true, true) => "planar+videotoolbox",
                (false, true, false) => "planar+libx264",
                (true, true, true) => "mixed+videotoolbox",
                (true, true, false) => "mixed+libx264",
                (false, false, true) => "none+videotoolbox",
                (false, false, false) => "none+libx264",
            })
        })();
        let effect = match rendered {
            Ok(effect) => effect,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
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
                        "翻页视频编码失败：{}",
                        String::from_utf8_lossy(&last).trim()
                    )
                    .into());
                }
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let measured = self.0.probe(output)?;
        if !measured.video
            || measured.audio != music.is_some()
            || (measured.duration - wanted).abs() > 0.10 + 1.0 / f64::from(timeline.fps)
        {
            return Err("翻页视频时长与计划不符".into());
        }
        Ok(effect)
    }
}

fn fit_page(image: RgbImage, (w, h): (u32, u32)) -> RgbImage {
    if image.dimensions() == (w, h) {
        return image;
    }
    if image.width().saturating_sub(w) <= 1
        && image.height().saturating_sub(h) <= 1
        && image.width() >= w
        && image.height() >= h
    {
        return imageops::crop_imm(&image, 0, 0, w, h).to_image();
    }
    let scale =
        (f64::from(w) / f64::from(image.width())).min(f64::from(h) / f64::from(image.height()));
    let width = (f64::from(image.width()) * scale)
        .round()
        .clamp(1.0, f64::from(w)) as u32;
    let height = (f64::from(image.height()) * scale)
        .round()
        .clamp(1.0, f64::from(h)) as u32;
    let view = imageops::resize(&image, width, height, imageops::FilterType::Lanczos3);
    let mut canvas = RgbImage::from_pixel(w, h, Rgb([255; 3]));
    imageops::replace(
        &mut canvas,
        &view,
        i64::from((w - width) / 2),
        i64::from((h - height) / 2),
    );
    canvas
}

fn turn_frame(
    current: &RgbImage,
    following: &RgbImage,
    output: &mut RgbImage,
    progress: f64,
    mirror: bool,
) -> Result<(), &'static str> {
    let (width, height) = output.dimensions();
    let (w, h) = (f64::from(width), f64::from(height));
    let strength = (progress * std::f64::consts::PI).sin();
    let edge = (w * (1.0 - progress)).round().max(1.0);
    let inset = (h * 0.11 * strength).round().min((h / 5.0).floor());
    let warp = perspective(
        [[0.0, 0.0], [edge, inset], [edge, h - inset], [0.0, h]],
        width,
        height,
    )?;
    let shadow = (w * 0.08).round().max(2.0);
    let spine = (w * 0.025).round().max(1.0);
    for (x, y, pixel) in output.enumerate_pixels_mut() {
        let view_x = f64::from(if mirror { width - 1 - x } else { x }) + 0.5;
        let view_y = f64::from(y) + 0.5;
        let boundary = inset * view_x / edge;
        let mut channels = if view_x <= edge && view_y >= boundary && view_y < h - boundary {
            let [sx, sy] = transform_point(warp, view_x, view_y);
            sample_bilinear(current, if mirror { w - sx } else { sx }, sy)
        } else {
            following[(x, y)].0.map(f32::from)
        };
        let offset = view_x - edge;
        let dim = if offset >= 0.0 && offset < shadow && (inset..h - inset).contains(&view_y) {
            105.0 * strength * (1.0 - offset / shadow).powi(2)
        } else if view_x < spine {
            35.0 * strength * (1.0 - view_x / spine)
        } else {
            0.0
        };
        if dim > 0.0 {
            channels = channels.map(|value| value * (1.0 - dim / 255.0) as f32);
        }
        *pixel = Rgb(channels.map(|value| value.round() as u8));
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn rongjing_page_video_counts_frames_and_mirrors_the_turn() {
    let timeline = Timeline {
        hold: 1.0,
        turn: 0.5,
        fps: 24,
        mirror: false,
    };
    assert_eq!(timeline.frames(3), (24, 12, 96));
    let from = RgbImage::from_pixel(40, 24, Rgb([200, 30, 30]));
    let to = RgbImage::from_pixel(40, 24, Rgb([30, 200, 30]));
    let mut left = RgbImage::new(40, 24);
    let mut right = left.clone();
    turn_frame(&from, &to, &mut left, 0.5, false).unwrap();
    turn_frame(&from, &to, &mut right, 0.5, true).unwrap();
    assert!(imageops::flip_horizontal(&left)
        .as_raw()
        .iter()
        .zip(right.as_raw())
        .all(|(a, b)| a.abs_diff(*b) <= 1));
    assert!(left
        .get_pixel(8, 12)
        .0
        .into_iter()
        .zip([200, 30, 30])
        .all(|(a, b)| a.abs_diff(b) <= 1));
    assert_eq!(*left.get_pixel(36, 12), Rgb([30, 200, 30]));
}
