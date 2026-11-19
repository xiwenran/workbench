use super::{
    check_running, extension, inspect, read_file, safe_name, source_path, unchanged,
    unique_directory, verify_output_project, write_proven_image, Backend, RunningJob, Source, MAX_INPUT,
};
use image::{imageops, DynamicImage, GenericImageView, ImageFormat, ImageReader, Rgb, RgbImage};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::File, io::Cursor, path::Path};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Strength {
    Low,
    Medium,
    High,
}

impl Strength {
    fn parse(value: &Value) -> Result<Self, String> {
        match value.as_str() {
            Some("low") => Ok(Self::Low),
            Some("medium") => Ok(Self::Medium),
            Some("high") => Ok(Self::High),
            _ => Err("去水印处理强度无效".into()),
        }
    }
}

struct Input {
    source: Source,
    format: ImageFormat,
    name: String,
}

pub(super) struct Job {
    strength: Strength,
    inputs: Vec<Input>,
}

impl Job {
    pub(super) fn load(
        backend: &Backend,
        project: &str,
        root: &Path,
        input: &Value,
    ) -> Result<Self, String> {
        if input.get("outputDirectory").is_some() {
            return Err("先在项目内生成，再用「保存成品」选择目标目录".into());
        }
        let strength = Strength::parse(&input["strength"])?;
        let target = match input["format"].as_str() {
            Some("PNG") => Some(ImageFormat::Png),
            Some("JPEG") => Some(ImageFormat::Jpeg),
            Some("original") => None,
            _ => return Err("请选择 PNG、JPEG 或保持原格式".into()),
        };
        let rows = input["sources"]
            .as_array()
            .filter(|rows| (1..=200).contains(&rows.len()))
            .ok_or("请选择 1 到 200 张待处理的图片")?;
        let inputs = rows
            .iter()
            .enumerate()
            .map(|(index, row)| {
                let (file, folder) = source(backend, project, root, row)?;
                let bytes = read_file(&folder, &file, MAX_INPUT)?;
                let (format, _) = inspect(&bytes)?;
                let name = row["name"]
                    .as_str()
                    .and_then(|name| name.rsplit(['/', '\\']).next())
                    .and_then(|name| Path::new(name).file_stem()?.to_str())
                    .map(safe_name)
                    .unwrap_or_else(|| (index + 1).to_string());
                Ok(Input {
                    source: Source {
                        file,
                        root: folder,
                        digest: Sha256::digest(bytes).into(),
                    },
                    format: target.unwrap_or(format),
                    name,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Self { strength, inputs })
    }

    pub(super) fn total(&self) -> usize {
        self.inputs.len()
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
        let mut directory = None;
        let mut filenames = HashSet::new();
        for (index, input) in self.inputs.into_iter().enumerate() {
            check_running(backend, job)?;
            let bytes = unchanged(
                &input.source.root,
                &input.source.file,
                MAX_INPUT,
                &input.source.digest,
            )?;
            let image = process(decode(&bytes)?, self.strength, &input.source.digest)?;
            let mut output = Cursor::new(Vec::new());
            encode(image, input.format, &mut output)?;
            check_running(backend, job)?;
            verify_output_project(backend, job, project, identity)?;
            let output_root = match &directory {
                Some(directory) => directory,
                None => directory.insert(unique_directory(visuals, "去水印")?),
            };
            let ext = extension(input.format)?;
            let filename = (1..)
                .map(|number| {
                    if number == 1 {
                        format!("{}.{ext}", input.name)
                    } else {
                        format!("{}_{}.{ext}", input.name, number)
                    }
                })
                .find(|name| filenames.insert(name.to_lowercase()))
                .ok_or("成品名称无法分配")?;
            let file = output_root.join(&filename);
            let proof = write_proven_image(&file, output.get_ref())?;
            let relative = file
                .strip_prefix(project)
                .map_err(|_| "成品不属于当前项目")?
                .to_string_lossy()
                .replace('\\', "/");
            let mut row = job.row.lock().map_err(|_| "任务状态不可用")?;
            row["results"].as_array_mut().ok_or("任务状态不可用")?.push(json!({
                "id":Uuid::new_v4(),"groupId":"dewatermark","templateKey":"","artifactId":format!("rongjing::{id}:{index}"),
                "imagePath":relative,"kind":"image","outputName":filename,"sourceName":"去水印","sourceProof":proof,"publishRel":filename,
                "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)
            }));
            row["completed"] = json!(index + 1);
        }
        Ok(())
    }
}

fn source(
    backend: &Backend,
    project: &str,
    root: &Path,
    row: &Value,
) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    source_path(
        backend,
        project,
        root,
        row["sourceId"].as_str().ok_or("请先导入要处理的图片")?,
    )
}

pub(super) fn preview(
    backend: &Backend,
    project: &str,
    root: &Path,
    input: &Value,
) -> Result<(File, File, (u32, u32)), String> {
    let strength = Strength::parse(&input["strength"])?;
    let (file, folder) = source(backend, project, root, &input["source"])?;
    let bytes = read_file(&folder, &file, MAX_INPUT)?;
    let original = decode(&bytes)?;
    let size = original.dimensions();
    let png = |image: &DynamicImage| -> Result<File, String> {
        let mut file = tempfile::tempfile().map_err(|_| "无法暂存图片预览")?;
        if image.width().max(image.height()) > 1920 {
            encode(image.thumbnail(1920, 1920), ImageFormat::Png, &mut file)?;
        } else {
            image
                .write_to(&mut file, ImageFormat::Png)
                .map_err(|_| "无法编码图片预览")?;
        }
        Ok(file)
    };
    let source_png = png(&original)?;
    let result = process(original, strength, &Sha256::digest(bytes).into())?;
    Ok((png(&result)?, source_png, size))
}

fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    let (format, _) = inspect(bytes)?;
    ImageReader::with_format(Cursor::new(bytes), format)
        .decode()
        .map_err(|_| "图片无法解码".into())
}

fn process(
    image: DynamicImage,
    strength: Strength,
    digest: &[u8; 32],
) -> Result<DynamicImage, String> {
    if strength == Strength::Low {
        return Ok(image);
    }
    let alpha = image.color().has_alpha().then(|| {
        image::GrayImage::from_fn(image.width(), image.height(), |x, y| {
            image::Luma([image.get_pixel(x, y)[3]])
        })
    });
    let original = image.into_rgb8();
    let (w, h) = original.dimensions();
    let scale = if strength == Strength::Medium {
        0.99
    } else {
        0.98
    };
    let resized = |n: u32| (f64::from(n) * scale).round_ties_even().max(1.0) as u32;
    let small = imageops::resize(
        &original,
        resized(w),
        resized(h),
        imageops::FilterType::Triangle,
    );
    let stretched = imageops::resize(&small, w, h, imageops::FilterType::Triangle);
    drop(small);
    let mut compressed = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut compressed, 95)
        .encode_image(&stretched)
        .map_err(|_| "图片重新编码失败")?;
    drop(stretched);
    let mut result = image::load_from_memory_with_format(&compressed, ImageFormat::Jpeg)
        .map_err(|_| "图片重新解码失败")?
        .into_rgb8();
    if original == result {
        result.get_pixel_mut(0, 0)[0] = result.get_pixel(0, 0)[0].wrapping_add(1);
    }
    if strength == Strength::High {
        high(&mut result, digest);
    }
    Ok(match alpha {
        Some(alpha) => DynamicImage::ImageRgba8(image::RgbaImage::from_fn(w, h, |x, y| {
            let [r, g, b] = result[(x, y)].0;
            image::Rgba([r, g, b, alpha[(x, y)][0]])
        })),
        None => DynamicImage::ImageRgb8(result),
    })
}

fn high(image: &mut RgbImage, digest: &[u8; 32]) {
    let mut seed = u64::from_le_bytes(
        digest[..8]
            .try_into()
            .expect("image digest has eight bytes"),
    ) | 1;
    let brightness = if digest[8] & 1 == 0 { 0.99 } else { 1.01 };
    let contrast = if digest[8] & 2 == 0 { 0.99 } else { 1.01 };
    let mut sum = 0.0;
    for pixel in image.pixels_mut() {
        for channel in &mut pixel.0 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            *channel = ((i16::from(*channel) + (seed % 5) as i16 - 2).clamp(0, 255) as f32
                * brightness)
                .clamp(0.0, 255.0) as u8;
        }
        let [r, g, b] = pixel.0.map(f64::from);
        sum += 0.299 * r + 0.587 * g + 0.114 * b;
    }
    let mean = (sum / (f64::from(image.width()) * f64::from(image.height()))).round() as f32;
    for channel in image.as_mut() {
        *channel = (mean + (f32::from(*channel) - mean) * contrast).clamp(0.0, 255.0) as u8;
    }
}

fn encode(
    image: DynamicImage,
    format: ImageFormat,
    writer: &mut (impl std::io::Write + std::io::Seek),
) -> Result<(), String> {
    if format == ImageFormat::Jpeg {
        let pixels = if image.color().has_alpha() {
            RgbImage::from_fn(image.width(), image.height(), |x, y| {
                let [r, g, b, a] = image.get_pixel(x, y).0;
                let alpha = u16::from(a);
                Rgb([r, g, b]
                    .map(|c| ((u16::from(c) * alpha + 255 * (255 - alpha) + 127) / 255) as u8))
            })
        } else {
            image.into_rgb8()
        };
        image::codecs::jpeg::JpegEncoder::new_with_quality(writer, 95)
            .encode_image(&pixels)
            .map_err(|_| "JPEG 成品无法编码".into())
    } else {
        let image = if matches!(format, ImageFormat::WebP | ImageFormat::Bmp) {
            if image.color().has_alpha() {
                DynamicImage::ImageRgba8(image.into_rgba8())
            } else {
                DynamicImage::ImageRgb8(image.into_rgb8())
            }
        } else {
            image
        };
        image
            .write_to(writer, format)
            .map_err(|error| format!("图片成品无法编码：{error}"))
    }
}

#[cfg(test)]
#[test]
fn rongjing_dewatermark_preserves_dimensions_and_alpha_and_can_keep_png() {
    let pixels = image::RgbaImage::from_fn(40, 36, |x, y| {
        image::Rgba([x as u8 * 5, y as u8 * 5, 110, (x + y) as u8])
    });
    let image = DynamicImage::ImageRgba8(pixels.clone());
    assert_eq!(
        process(image.clone(), Strength::Low, &[0; 32])
            .unwrap()
            .into_rgba8(),
        pixels
    );
    let after = process(image, Strength::High, &[2; 32])
        .unwrap()
        .into_rgba8();
    assert_eq!(after.dimensions(), pixels.dimensions());
    assert_ne!(after, pixels);
    assert!(after
        .pixels()
        .zip(pixels.pixels())
        .all(|(a, b)| a[3] == b[3]));
    let mut saved = Cursor::new(Vec::new());
    encode(
        DynamicImage::ImageRgba8(after.clone()),
        ImageFormat::Png,
        &mut saved,
    )
    .unwrap();
    assert_eq!(decode(saved.get_ref()).unwrap().into_rgba8(), after);
}
