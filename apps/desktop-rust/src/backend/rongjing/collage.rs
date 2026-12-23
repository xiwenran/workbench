use super::{
    capture_reference, check_running, decode, extension, inspect, media, read_file, safe_name, unchanged,
    unique_directory, uploaded_background, verify_output_project, write_proven_image, Backend, RunningJob,
    Source, MAX_INPUT,
};
use image::{imageops, ImageFormat, Rgb, RgbImage};
use media::variation::{self, Level};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Cursor, ops::Range, path::Path};
use uuid::Uuid;

mod lettering;
#[cfg(target_os = "macos")]
mod macos_cover;
pub(super) mod library;

pub(super) const MAX_SOURCES: usize = 200;

pub(super) struct Job {
    layout: Layout,
    name: String,
    sources: Vec<Source>,
    pages: Vec<Range<usize>>,
    preview_page: Option<(usize, usize)>,
    background: Option<Source>,
    blur: u32,
    format: ImageFormat,
    appearance: Appearance,
    teacher_cover: bool,
    lettering: Option<lettering::Layer>,
    variation: Level,
    variation_key: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Appearance {
    Legacy,
    Auto,
    Color,
    Image,
}

struct Backdrop {
    source: Option<RgbImage>,
    cached: Option<RgbImage>,
}

pub(super) const TEACHER_COVER: &str = "教师课件双页封面";

#[cfg(target_os = "macos")]
pub(super) fn cover_preview(
    backend: &Backend, root: &Path, project: &str, project_root: &Path,
    sources: &[Value], title: &str, subtitle: &str,
) -> Result<std::fs::File, String> {
    let input = json!({"sources":sources,"backgroundBlur":32,"appearance":{"background":"auto"},
        "template":{"name":TEACHER_COVER,"layout":"grid","rows":2,"cols":1,"gap":4,"padding":0,
        "backgroundColor":"#FFFFFF","cellAspectRatio":0,"outputWidth":1920,"outputHeight":2560,"outputCount":1}});
    let mut job = Job::load(backend, root, project, project_root, &input, ImageFormat::Png, Some(0))?;
    job.lettering = Some(lettering::Layer::teacher(macos_cover::title_layer(title, subtitle)?));
    job.preview().map(|(image, _, _)| image)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn cover_preview(
    _backend: &Backend, _root: &Path, _project: &str, _project_root: &Path,
    _sources: &[Value], _title: &str, _subtitle: &str,
) -> Result<std::fs::File, String> {
    Err("当前平台暂不支持教师双页封面文字排版，请改用基础拼图模板".into())
}

impl Job {
    pub(super) fn load(
        backend: &Backend,
        root: &Path,
        project_id: &str,
        project: &Path,
        input: &Value,
        format: ImageFormat,
        preview_index: Option<usize>,
    ) -> Result<Self, String> {
        if input.get("outputDirectory").is_some() {
            return Err("先在项目内生成，再用「保存成品」选择目标目录".into());
        }
        let variation = Level::parse(&input["diversify"])?;
        let variation_key = match input.get("variationKey") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|value| super::is_thread_id(value))
                    .ok_or("拼图差异化编号无效")?
                    .to_owned(),
            ),
        };
        let layout = Layout::load(&input["template"])?;
        let teacher_cover = input["template"]["name"] == "教师课件双页封面";
        let lettering = lettering::Layer::load(&input["appearance"]["textLayer"], layout.width)?;
        let appearance = match input.get("appearance") {
            None => Appearance::Legacy,
            Some(settings) => match settings["background"].as_str() {
                Some("auto") => Appearance::Auto,
                Some("color") => Appearance::Color,
                Some("image") => Appearance::Image,
                _ => return Err("请选择拼图背景方式".into()),
            },
        };
        let selected = input["sources"]
            .as_array()
            .filter(|rows| (1..=MAX_SOURCES).contains(&rows.len()))
            .ok_or("请选择 1 到 200 张拼图来源")?;
        let requested = if appearance == Appearance::Legacy {
            0
        } else {
            layout.output_count
        };
        let planned = split(selected.len(), layout.capacity(), requested);
        let preview_page = preview_index.map(|index| (index, planned.len()));
        let groups = if let Some(index) = preview_index {
            let chosen = planned.get(index).ok_or("拼图预览页码超出范围")?.clone();
            if appearance == Appearance::Auto && index > 0 {
                vec![planned[0].clone(), chosen]
            } else {
                vec![chosen]
            }
        } else {
            planned
        };
        let mut sources = Vec::new();
        let mut pages = Vec::with_capacity(groups.len());
        for group in groups {
            let start = sources.len();
            for source in &selected[group] {
                let (selected, bytes) = capture_reference(backend, project_id, project, source)?;
                inspect(&bytes)?;
                sources.push(selected);
            }
            pages.push(start..sources.len());
        }
        let background = if input["backgroundId"].is_null() {
            if appearance == Appearance::Image {
                return Err("请先上传拼图背景图".into());
            }
            None
        } else {
            if !matches!(appearance, Appearance::Legacy | Appearance::Image) {
                return Err("当前拼图背景方式无需上传背景图".into());
            }
            let id = input["backgroundId"].as_str().ok_or("拼图背景标识无效")?;
            let (file, directory) = uploaded_background(root, id)?;
            Some(capture(file, directory)?)
        };
        let blur = number(
            input,
            "backgroundBlur",
            0,
            50,
            Some(if appearance == Appearance::Legacy {
                0
            } else {
                32
            }),
        )?;
        let source_name = input["sourceName"]
            .as_str()
            .filter(|name| !name.trim().is_empty());
        let name = safe_name(
            source_name
                .or(input["template"]["name"].as_str())
                .unwrap_or("拼图"),
        );
        Ok(Self {
            layout,
            name,
            sources,
            pages,
            preview_page,
            background,
            blur,
            format,
            appearance,
            teacher_cover,
            lettering,
            variation,
            variation_key,
        })
    }

    pub(super) fn total(&self) -> usize {
        self.pages.len()
    }

    pub(super) fn preview(&self) -> Result<(std::fs::File, usize, usize), String> {
        let (index, total) = self.preview_page.unwrap_or((0, self.pages.len()));
        let mut backdrop = self.backdrop()?;
        let first = self.pages.first().ok_or("本次没有可拼图的图片")?;
        let page = if self.preview_page.is_some() && self.pages.len() > 1 {
            self.render(&self.sources[first.clone()], &mut backdrop, || Ok(()))?;
            self.pages.last().ok_or("本次没有可预览的拼图")?
        } else {
            first
        };
        let picture = self.render(&self.sources[page.clone()], &mut backdrop, || Ok(()))?;
        let picture = self.variant(picture, "collage-preview", index);
        let mut file = tempfile::tempfile().map_err(|_| "无法暂存拼图预览")?;
        picture
            .write_to(&mut file, ImageFormat::Png)
            .map_err(|_| "无法生成拼图预览")?;
        Ok((file, index, total))
    }

    fn variant(&self, picture: RgbImage, fallback_key: &str, index: usize) -> RgbImage {
        if !self.variation.enabled() {
            return picture;
        }
        let key = self.variation_key.as_deref().unwrap_or(fallback_key);
        self.variation.render(picture, variation::seed(key, index))
    }

    fn backdrop(&self) -> Result<Backdrop, String> {
        Ok(Backdrop {
            source: self.background.as_ref().map(load_image).transpose()?,
            cached: None,
        })
    }

    fn render(
        &self,
        sources: &[Source],
        backdrop: &mut Backdrop,
        active: impl Fn() -> Result<(), String>,
    ) -> Result<RgbImage, String> {
        let first = load_image(sources.first().ok_or("没有可拼图的图片")?)?;
        let legacy = self.appearance == Appearance::Legacy;
        let geometry = self.layout.geometry(
            first.dimensions(),
            if legacy { self.layout.height } else { 0 },
        )?;
        let mut content = match (legacy, &backdrop.source) {
            (true, Some(image)) => blur(
                cover(image, geometry.width, geometry.height, false),
                self.blur,
            ),
            _ => RgbImage::from_pixel(geometry.width, geometry.height, self.layout.color),
        };
        self.layout
            .place(&mut content, &first, &geometry, 0, !legacy);
        drop(first);
        for (slot, source) in sources.iter().enumerate().skip(1) {
            active()?;
            let image = load_image(source)?;
            self.layout
                .place(&mut content, &image, &geometry, slot, !legacy);
        }
        if legacy {
            return Ok(content);
        }
        let width = geometry.width;
        let height = if self.layout.height == 0 {
            geometry.height
        } else {
            self.layout.height
        };
        let use_backdrop = self.appearance != Appearance::Color;
        let mut picture = if use_backdrop {
            if backdrop
                .cached
                .as_ref()
                .is_none_or(|image| image.dimensions() != (width, height))
            {
                let source = backdrop.source.as_ref().unwrap_or(&content);
                backdrop.cached = Some(blur(cover(source, width, height, true), self.blur));
                if self.appearance == Appearance::Auto
                    && self.layout.height == 0
                    && backdrop.source.is_none()
                {
                    backdrop.source = Some(content.clone());
                }
            }
            backdrop.cached.as_ref().ok_or("拼图底图未生成")?.clone()
        } else {
            RgbImage::from_pixel(width, height, self.layout.color)
        };
        let inset = if use_backdrop {
            let ratio = if self.teacher_cover { 0.025 } else { 0.045 };
            ((f64::from(width) * ratio).round() as u32).min((height - 1) / 2)
        } else {
            0
        };
        draw_contained(
            &mut picture,
            &content,
            inset,
            inset,
            width - 2 * inset,
            height - 2 * inset,
        );
        if let Some(lettering) = &self.lettering {
            lettering.draw(&mut picture, self.teacher_cover);
        }
        Ok(picture)
    }

    pub(super) fn run(
        self,
        backend: &Backend,
        job: &RunningJob,
        project: &Path,
        visuals: &Path,
        identity: (u64, u64),
        id: &str,
    ) -> Result<(), String> {
        check_running(backend, job)?;
        let mut backdrop = self.backdrop()?;
        let ext = extension(self.format)?;
        let mut output = None;
        for (index, page) in self.pages.iter().enumerate() {
            check_running(backend, job)?;
            let picture = self.render(&self.sources[page.clone()], &mut backdrop, || {
                check_running(backend, job)
            })?;
            let picture = self.variant(picture, id, index);
            let mut encoded = Cursor::new(Vec::new());
            if self.format == ImageFormat::Jpeg {
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 95)
                    .encode_image(&picture)
                    .map_err(|error| error.to_string())?;
            } else {
                picture
                    .write_to(&mut encoded, self.format)
                    .map_err(|error| error.to_string())?;
            }
            check_running(backend, job)?;
            verify_output_project(backend, job, project, identity)?;
            let directory = match &output {
                Some(directory) => directory,
                None => output.insert(unique_directory(visuals, &self.name)?),
            };
            let filename = format!("{}.{ext}", index + 1);
            let file = directory.join(&filename);
            let proof = write_proven_image(&file, encoded.get_ref())?;
            let relative = file
                .strip_prefix(project)
                .map_err(|_| "成品不属于当前项目")?
                .to_string_lossy()
                .replace('\\', "/");
            let mut row = job.row.lock().map_err(|_| "任务状态不可用")?;
            let results = row["results"].as_array_mut().ok_or("任务状态不可用")?;
            results.push(json!({"id":Uuid::new_v4(),"groupId":"collage","templateKey":"collage",
                "artifactId":format!("rongjing::{id}:{index}"),"imagePath":relative,"kind":"image",
                "sourceKey":"collage","sourceName":self.name,"sourceProof":proof,"publishRel":filename,
                "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
            row["completed"] = json!(index + 1);
        }
        Ok(())
    }
}

fn split(count: usize, capacity: usize, requested: usize) -> Vec<Range<usize>> {
    let minimum = count.div_ceil(capacity);
    if requested <= minimum {
        return (0..count)
            .step_by(capacity)
            .map(|start| start..count.min(start + capacity))
            .collect();
    }
    let mut cursor = 0;
    let total = requested.min(count);
    (0..total)
        .map(|index| {
            let start = cursor;
            cursor += (count - cursor).div_ceil(total - index);
            start..cursor
        })
        .collect()
}

fn capture(file: std::path::PathBuf, root: std::path::PathBuf) -> Result<Source, String> {
    let bytes = read_file(&root, &file, MAX_INPUT)?;
    inspect(&bytes)?;
    Ok(Source {
        file,
        root,
        digest: Sha256::digest(bytes).into(),
    })
}

fn load_image(source: &Source) -> Result<RgbImage, String> {
    decode(&unchanged(
        &source.root,
        &source.file,
        MAX_INPUT,
        &source.digest,
    )?)
}

fn number(
    value: &Value,
    key: &str,
    min: u32,
    max: u32,
    default: Option<u32>,
) -> Result<u32, String> {
    value
        .get(key)
        .map_or(default.map(u64::from), Value::as_u64)
        .filter(|value| (u64::from(min)..=u64::from(max)).contains(value))
        .map(|value| value as u32)
        .ok_or_else(|| format!("拼图参数 {key} 超出范围"))
}

struct Layout {
    hero: bool,
    rows: u32,
    cols: u32,
    gap: u32,
    padding: u32,
    width: u32,
    height: u32,
    output_count: usize,
    ratio: f64,
    color: Rgb<u8>,
}

struct Geometry {
    width: u32,
    height: u32,
    cell_width: u32,
    cell_height: u32,
    hero_height: u32,
}

impl Layout {
    fn load(spec: &Value) -> Result<Self, String> {
        let hero = match spec["layout"].as_str() {
            Some("hero") => true,
            Some("grid" | "horizontal" | "vertical") => false,
            _ => return Err("请选择有效的拼图布局".into()),
        };
        let rows = number(spec, "rows", 1, 4, None)?;
        let cols = number(spec, "cols", 1, 6, None)?;
        let gap = number(spec, "gap", 0, 200, None)?;
        let padding = number(spec, "padding", 0, 200, None)?;
        let width = number(spec, "outputWidth", 100, 8000, None)?;
        let height = number(spec, "outputHeight", 0, 8000, None)?;
        let output_count = number(spec, "outputCount", 0, 100, Some(0))? as usize;
        let ratio = spec["cellAspectRatio"]
            .as_f64()
            .filter(|ratio| (0.0..=10.0).contains(ratio))
            .ok_or("拼图单格比例无效")?;
        let color = spec["backgroundColor"]
            .as_str()
            .and_then(|color| color.strip_prefix('#'))
            .filter(|color| {
                matches!(color.len(), 3 | 6) && color.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
            .ok_or("请选择有效的拼图背景颜色")?;
        let color = if color.len() == 3 {
            color.chars().flat_map(|ch| [ch, ch]).collect()
        } else {
            color.to_owned()
        };
        let hex = |start| {
            u8::from_str_radix(&color[start..start + 2], 16).map_err(|_| "拼图背景颜色无效")
        };
        if width < padding * 2 + gap * (cols - 1) + cols {
            return Err("输出宽度不足，请减小间距、边距或列数".into());
        }
        if height != 0 {
            media::check_image_size(width, height)?;
            if height < padding * 2 + gap * (rows - 1) + rows + u32::from(hero) * (1 + gap) {
                return Err("输出高度不足，请减小间距、边距或行数".into());
            }
        }
        Ok(Self {
            hero,
            rows,
            cols,
            gap,
            padding,
            width,
            height,
            output_count,
            ratio,
            color: Rgb([hex(0)?, hex(2)?, hex(4)?]),
        })
    }

    fn capacity(&self) -> usize {
        (self.rows * self.cols) as usize + usize::from(self.hero)
    }

    fn geometry(
        &self,
        (first_w, first_h): (u32, u32),
        fixed_height: u32,
    ) -> Result<Geometry, String> {
        let inner = self.width - self.padding * 2;
        let cell_width = (inner - self.gap * (self.cols - 1)) / self.cols;
        let spaces = self.padding * 2 + self.gap * (self.rows - 1 + u32::from(self.hero));
        let ratio = if self.ratio == 0.0 {
            f64::from(first_w) / f64::from(first_h)
        } else {
            self.ratio
        };
        let (hero_height, cell_height, height) = if fixed_height == 0 {
            let scaled = |width| (f64::from(width) / ratio).round_ties_even().max(1.0) as u32;
            let hero_height = if self.hero { scaled(inner) } else { 0 };
            let cell_height = scaled(cell_width);
            let height = u64::from(spaces)
                + u64::from(hero_height)
                + u64::from(cell_height) * u64::from(self.rows);
            (
                hero_height,
                cell_height,
                u32::try_from(height).map_err(|_| "拼图画布过大")?,
            )
        } else {
            let available = fixed_height - spaces;
            let hero_height = if self.hero {
                ((f64::from(available) * 0.58).round_ties_even() as u32)
                    .clamp(1, available - self.rows)
            } else {
                0
            };
            (
                hero_height,
                (available - hero_height) / self.rows,
                fixed_height,
            )
        };
        media::check_image_size(self.width, height)?;
        Ok(Geometry {
            width: self.width,
            height,
            cell_width,
            cell_height,
            hero_height,
        })
    }

    fn place(
        &self,
        output: &mut RgbImage,
        image: &RgbImage,
        size: &Geometry,
        index: usize,
        preserve: bool,
    ) {
        let (left, top, width, height) = if self.hero && index == 0 {
            (
                self.padding,
                self.padding,
                size.width - 2 * self.padding,
                size.hero_height,
            )
        } else {
            let index = index as u32 - u32::from(self.hero);
            (
                self.padding + (index % self.cols) * (size.cell_width + self.gap),
                self.padding
                    + if self.hero {
                        size.hero_height + self.gap
                    } else {
                        0
                    }
                    + (index / self.cols) * (size.cell_height + self.gap),
                size.cell_width,
                size.cell_height,
            )
        };
        if preserve {
            draw_contained(output, image, left, top, width, height);
        } else {
            imageops::replace(
                output,
                &cover(image, width, height, false),
                i64::from(left),
                i64::from(top),
            );
        }
    }
}

fn draw_contained(
    output: &mut RgbImage,
    source: &RgbImage,
    left: u32,
    top: u32,
    width: u32,
    height: u32,
) {
    let scale = (f64::from(width) / f64::from(source.width()))
        .min(f64::from(height) / f64::from(source.height()));
    let w = (f64::from(source.width()) * scale)
        .round()
        .clamp(1.0, f64::from(width)) as u32;
    let h = (f64::from(source.height()) * scale)
        .round()
        .clamp(1.0, f64::from(height)) as u32;
    let fitted = imageops::resize(source, w, h, imageops::FilterType::Lanczos3);
    imageops::replace(
        output,
        &fitted,
        i64::from(left + (width - w) / 2),
        i64::from(top + (height - h) / 2),
    );
}

fn blur(image: RgbImage, sigma: u32) -> RgbImage {
    if sigma > 0 {
        imageops::blur(&image, sigma as f32)
    } else {
        image
    }
}

fn cover(source: &RgbImage, width: u32, height: u32, overscan: bool) -> RgbImage {
    let (sw, sh) = source.dimensions();
    let (sw64, sh64, width64, height64) = (
        u64::from(sw),
        u64::from(sh),
        u64::from(width),
        u64::from(height),
    );
    let zoom = |dimension: u64| {
        if overscan {
            (dimension * 100 / 108).max(1)
        } else {
            dimension
        }
    };
    let crop_w = zoom((sh64 * width64 / height64).clamp(1, sw64)) as u32;
    let crop_h = zoom((sw64 * height64 / width64).clamp(1, sh64)) as u32;
    let cropped = imageops::crop_imm(source, (sw - crop_w) / 2, (sh - crop_h) / 2, crop_w, crop_h);
    imageops::resize(&*cropped, width, height, imageops::FilterType::Lanczos3)
}

#[cfg(test)]
#[test]
fn rongjing_collage_keeps_hero_order_spacing_and_output_size() {
    let spec = json!({"layout":"hero","rows":1,"cols":2,"gap":4,"padding":6,
        "outputWidth":100,"outputHeight":132,"cellAspectRatio":0,"backgroundColor":"#fff"});
    let layout = Layout::load(&spec).unwrap();
    assert_eq!(layout.capacity(), 3);
    let size = layout.geometry((48, 32), layout.height).unwrap();
    let mut output = RgbImage::from_pixel(size.width, size.height, layout.color);
    for (index, color) in [Rgb([255, 0, 0]), Rgb([0, 255, 0]), Rgb([0, 0, 255])]
        .into_iter()
        .enumerate()
    {
        layout.place(
            &mut output,
            &RgbImage::from_pixel(48, 32, color),
            &size,
            index,
            false,
        );
    }
    assert_eq!(output.dimensions(), (100, 132));
    assert_eq!(*output.get_pixel(12, 15), Rgb([255, 0, 0]));
    assert_eq!(*output.get_pixel(12, 108), Rgb([0, 255, 0]));
    assert_eq!(*output.get_pixel(59, 108), Rgb([0, 0, 255]));
    assert_eq!(*output.get_pixel(50, 108), Rgb([255; 3]));
    assert!(Layout::load(&json!({})).is_err());

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let sources = [Rgb([255, 0, 0]), Rgb([0, 255, 0]), Rgb([0, 0, 255])]
        .into_iter()
        .enumerate()
        .map(|(index, color)| {
            let file = root.join(format!("{index}.png"));
            RgbImage::from_pixel(48, 32, color).save(&file).unwrap();
            capture(file, root.clone()).unwrap()
        })
        .collect();
    let mut job = Job {
        layout,
        sources,
        pages: vec![0..3],
        preview_page: None,
        background: None,
        blur: 0,
        format: ImageFormat::Png,
        name: "拼图".into(),
        appearance: Appearance::Legacy,
        teacher_cover: false,
        lettering: None,
        variation: Level::None,
        variation_key: None,
    };
    let (mut file, _, _) = job.preview().unwrap();
    use std::io::{Read, Seek};
    file.rewind().unwrap();
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    assert_eq!(decode(&bytes).unwrap(), output);

    job.appearance = Appearance::Auto;
    job.blur = 3;
    let mut backdrop = job.backdrop().unwrap();
    let first = job
        .render(&job.sources[..1], &mut backdrop, || Ok(()))
        .unwrap();
    let next = job
        .render(&job.sources[1..2], &mut backdrop, || Ok(()))
        .unwrap();
    assert_eq!(first.dimensions(), (100, 132));
    assert_eq!(first.get_pixel(50, 2), next.get_pixel(50, 2));
    assert_ne!(first, next);
    job.variation = Level::Medium;
    job.variation_key = Some("draft".into());
    assert_eq!(
        job.variant(first.clone(), "preview", 0),
        job.variant(first, "export", 0)
    );
    job.pages = vec![0..1, 1..2];
    job.preview_page = Some((2, 4));
    let (mut later, index, total) = job.preview().unwrap();
    assert_eq!((index, total), (2, 4));
    bytes.clear();
    later.rewind().unwrap();
    later.read_to_end(&mut bytes).unwrap();
    assert_eq!(decode(&bytes).unwrap(), job.variant(next, "export", index));
    assert_eq!(split(10, 4, 0), vec![0..4, 4..8, 8..10]);
    assert_eq!(split(10, 4, 4), vec![0..3, 3..6, 6..8, 8..10]);
}
