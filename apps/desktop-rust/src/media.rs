use image::imageops::{self, FilterType};
use image::{GrayImage, ImageFormat, ImageReader, Luma, Rgb, RgbImage};
use std::error::Error;
use std::ffi::OsString;
use std::io::BufWriter;
use std::path::PathBuf;

pub(crate) mod detection;
mod paper;
mod realism;
pub(crate) mod variation;
pub mod video;

type Point = [f64; 2];
pub(crate) type Quad = [Point; 4];

#[derive(Clone, Copy)]
pub(crate) enum Fit {
    Stretch,
    Contain,
    Cover,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Surface {
    Screen,
    Paper,
}

impl Fit {
    pub(crate) fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "stretch" => Ok(Self::Stretch),
            "contain" => Ok(Self::Contain),
            "cover" => Ok(Self::Cover),
            _ => Err("图片适配方式无效"),
        }
    }
}

pub fn compose_screen_command(
    mut args: impl Iterator<Item = OsString>,
) -> Result<(), Box<dyn Error>> {
    let (Some(source), Some(background), Some(points), Some(fit), Some(output)) = (
        args.next(),
        args.next(),
        args.next(),
        args.next(),
        args.next(),
    ) else {
        return Err("用法：--compose-screen <页面> <背景> <四角 JSON> <stretch|contain|cover> <新 PNG／JPEG 路径> [输出宽度] [实拍强度]".into());
    };
    let points: Quad = serde_json::from_str(points.to_str().ok_or("四角坐标无效")?)?;
    let fit = Fit::parse(fit.to_str().unwrap_or_default())?;
    let width = args
        .next()
        .map(|width| {
            width
                .into_string()
                .ok()
                .and_then(|width| width.parse::<u32>().ok())
        })
        .unwrap_or(Some(0))
        .filter(|width| [0, 1920, 2560, 3840].contains(width))
        .ok_or("图片输出宽度无效")?;
    let strength = args
        .next()
        .map(|value| {
            value
                .to_str()
                .and_then(|value| value.parse::<u8>().ok())
                .filter(|value| *value <= 100)
        })
        .unwrap_or(Some(0))
        .ok_or("实拍强度无效")?;
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let output = PathBuf::from(output);
    let format = ImageFormat::from_path(&output)?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg) {
        return Err("请选择 PNG 或 JPEG 输出".into());
    }
    let source = ImageReader::open(source)?
        .with_guessed_format()?
        .decode()?
        .into_rgb8();
    let background = ImageReader::open(background)?
        .with_guessed_format()?
        .decode()?
        .into_rgb8();
    let result = compose(
        source,
        background,
        points,
        fit,
        width,
        None,
        strength,
        Surface::Screen,
    )?;

    // The caller allocates a path for this run. Never overwrite an existing export.
    let mut encoded = std::io::Cursor::new(Vec::new());
    if format == ImageFormat::Jpeg {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 95)
            .encode_image(&result)?;
    } else {
        result.write_to(&mut encoded, format)?;
    }
    let parent = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    let mut writer = BufWriter::new(file.as_file_mut());
    use std::io::Write;
    writer.write_all(encoded.get_ref())?;
    writer.flush()?;
    drop(writer);
    file.as_file().sync_all()?;
    file.persist_noclobber(output)?;
    println!(
        "{}",
        serde_json::json!({"width":result.width(),"height":result.height(),"bytes":encoded.get_ref().len()})
    );
    Ok(())
}

pub(crate) fn compose(
    source: RgbImage,
    background: RgbImage,
    points: Quad,
    fit: Fit,
    width: u32,
    template_size: Option<(u32, u32)>,
    realism_strength: u8,
    surface: Surface,
) -> Result<RgbImage, &'static str> {
    let (background_width, background_height) = background.dimensions();
    let mut points = order_points(points)?;
    let (template_width, template_height) =
        template_size.unwrap_or((background_width, background_height));
    check_image_size(template_width, template_height)?;
    let (width, height) = if width == 0 {
        (template_width, template_height)
    } else {
        let height = (f64::from(width) * f64::from(template_height) / f64::from(template_width))
            .round_ties_even()
            .max(1.0) as u32;
        (width, height)
    };
    let mut result = if (width, height) != (background_width, background_height) {
        check_image_size(width, height)?;
        for point in &mut points {
            point[0] *= f64::from(width) / f64::from(background_width);
            point[1] *= f64::from(height) / f64::from(background_height);
        }
        imageops::resize(&background, width, height, FilterType::Lanczos3)
    } else {
        check_image_size(background_width, background_height)?;
        background
    };
    let mut source = fit_image(source, points, fit)?;
    if surface == Surface::Paper {
        source = paper::prepare(source);
    }
    let transform = perspective(points, source.width(), source.height())?;
    let (w, h) = result.dimensions();
    let min_x = points
        .iter()
        .map(|p| p[0])
        .fold(f64::INFINITY, f64::min)
        .floor()
        .clamp(0.0, f64::from(w)) as u32;
    let min_y = points
        .iter()
        .map(|p| p[1])
        .fold(f64::INFINITY, f64::min)
        .floor()
        .clamp(0.0, f64::from(h)) as u32;
    let max_x = points
        .iter()
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max)
        .ceil()
        .clamp(0.0, f64::from(w)) as u32;
    let max_y = points
        .iter()
        .map(|p| p[1])
        .fold(f64::NEG_INFINITY, f64::max)
        .ceil()
        .clamp(0.0, f64::from(h)) as u32;
    if min_x == max_x || min_y == max_y {
        return Err("模板四角在背景范围之外");
    }
    let realism = (surface != Surface::Paper && realism_strength > 0).then(|| {
        realism::Realism::prepare(
            &result,
            points,
            [min_x, min_y, max_x, max_y],
            realism_strength,
        )
    });

    let inside = |x: f64, y: f64| {
        points
            .iter()
            .zip(points.iter().cycle().skip(1))
            .all(|(a, b)| cross(*a, *b, [x, y]) >= 0.0)
    };
    if let Some(realism) = &realism {
        for y in min_y..max_y {
            let fy = f64::from(y);
            for x in min_x..max_x {
                let fx = f64::from(x);
                let c0 = inside(fx, fy);
                let c1 = inside(fx + 1.0, fy);
                let c2 = inside(fx + 1.0, fy + 1.0);
                let c3 = inside(fx, fy + 1.0);
                let hits = if c0 && c1 && c2 && c3 {
                    16u8
                } else {
                    let mut count = 0u8;
                    for sub_y in 0..4 {
                        let py = fy + (f64::from(sub_y) + 0.5) * 0.25;
                        for sub_x in 0..4 {
                            let px = fx + (f64::from(sub_x) + 0.5) * 0.25;
                            if inside(px, py) {
                                count += 1;
                            }
                        }
                    }
                    count
                };
                if hits == 0 {
                    continue;
                }
                let opacity = f32::from(hits) / 16.0;
                let [raw_sx, raw_sy] = transform_point(transform, fx + 0.5, fy + 0.5);
                let sx = raw_sx.clamp(0.0, f64::from(source.width()) - 1e-4);
                let sy = raw_sy.clamp(0.0, f64::from(source.height()) - 1e-4);
                let sample = realism.transform_pixel(x, y, sample_bilinear(&source, sx, sy));
                let pixel = result.get_pixel_mut(x, y);
                for channel in 0..3 {
                    pixel[channel] = (f32::from(pixel[channel]) * (1.0 - opacity)
                        + sample[channel] * opacity)
                        .round()
                        .clamp(0.0, 255.0) as u8;
                }
            }
        }
        return Ok(result);
    }

    // Keep the mask small when a template places the screen in a small region.
    let padding = 8u32;
    let mask_width = max_x - min_x + padding * 2;
    let mask_height = max_y - min_y + padding * 2;
    let hard = GrayImage::from_fn(mask_width, mask_height, |x, y| {
        let x = f64::from(x) + f64::from(min_x) - f64::from(padding);
        let y = f64::from(y) + f64::from(min_y) - f64::from(padding);
        Luma([if inside(x.floor(), y.floor()) { 255 } else { 0 }])
    });
    let eroded = GrayImage::from_fn(mask_width, mask_height, |x, y| {
        let present = (y.saturating_sub(1)..=(y + 1).min(mask_height - 1)).all(|row| {
            (x.saturating_sub(1)..=(x + 1).min(mask_width - 1)).all(|col| hard[(col, row)][0] != 0)
        });
        Luma([if present { 255 } else { 0 }])
    });
    let soft = imageops::blur(&eroded, if surface == Surface::Paper { 3.0 } else { 2.0 });
    let paper = (surface == Surface::Paper)
        .then(|| paper::Layer::new(&source, &result, transform, [min_x, min_y, max_x, max_y]));
    for y in min_y..max_y {
        for x in min_x..max_x {
            let mask_x = x - min_x + padding;
            let mask_y = y - min_y + padding;
            if hard[(mask_x, mask_y)][0] == 0 {
                continue;
            }
            let mut opacity = f32::from(soft[(mask_x, mask_y)][0]) / 255.0;
            let [sx, sy] = transform_point(transform, f64::from(x) + 0.5, f64::from(y) + 0.5);
            let sample = if let Some(paper) = &paper {
                opacity *= paper::source_edge(source.dimensions(), sx, sy) * 0.96;
                paper.pixel(x, y)
            } else {
                sample_bilinear(&source, sx, sy)
            };
            let pixel = result.get_pixel_mut(x, y);
            for channel in 0..3 {
                pixel[channel] =
                    (f32::from(pixel[channel]) * (1.0 - opacity) + sample[channel] * opacity) as u8;
            }
        }
    }
    Ok(result)
}

pub(crate) fn check_image_size(w: u32, h: u32) -> Result<(), &'static str> {
    if w == 0 || h == 0 || w.max(h) > 30_000 || u64::from(w) * u64::from(h) > 40_000_000 {
        return Err("输出尺寸过大或无效，请降低分辨率");
    }
    Ok(())
}

fn cross(a: Point, b: Point, p: Point) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

pub(crate) fn order_points(points: Quad) -> Result<Quad, &'static str> {
    if points.iter().flatten().any(|part| !part.is_finite()) {
        return Err("模板角点无效");
    }
    let extreme = |measure: fn(Point) -> f64, min: bool| -> Point {
        points
            .iter()
            .copied()
            .reduce(|best, point| {
                if (min && measure(point) < measure(best))
                    || (!min && measure(point) > measure(best))
                {
                    point
                } else {
                    best
                }
            })
            .expect("four points")
    };
    let sum = |p: Point| p[0] + p[1];
    let difference = |p: Point| p[1] - p[0];
    let points = [
        extreme(sum, true),
        extreme(difference, true),
        extreme(sum, false),
        extreme(difference, false),
    ];
    if (0..4).any(|i| cross(points[i], points[(i + 1) % 4], points[(i + 2) % 4]) <= 0.0) {
        return Err("模板四角须构成凸四边形");
    }
    Ok(points)
}

fn fit_image(image: RgbImage, [tl, tr, br, bl]: Quad, fit: Fit) -> Result<RgbImage, &'static str> {
    if matches!(fit, Fit::Stretch) {
        return Ok(image);
    }
    let distance = |a: Point, b: Point| (a[0] - b[0]).hypot(a[1] - b[1]);
    let target_ratio =
        (distance(tl, tr) + distance(bl, br)) / (distance(tl, bl) + distance(tr, br));
    let (w, h) = image.dimensions();
    let source_ratio = f64::from(w) / f64::from(h);
    if !target_ratio.is_finite()
        || target_ratio <= 0.0
        || (source_ratio - target_ratio).abs() < 0.001
    {
        return Ok(image);
    }
    let from_width = (f64::from(w) / target_ratio).round_ties_even().max(1.0) as u32;
    let from_height = (f64::from(h) * target_ratio).round_ties_even().max(1.0) as u32;
    if matches!(fit, Fit::Cover) {
        let (cw, ch) = if source_ratio > target_ratio {
            (from_height.min(w), h)
        } else {
            (w, from_width.min(h))
        };
        return Ok(imageops::crop_imm(&image, (w - cw) / 2, (h - ch) / 2, cw, ch).to_image());
    }
    let (cw, ch) = if source_ratio > target_ratio {
        (w, from_width.max(h))
    } else {
        (from_height.max(w), h)
    };
    check_image_size(cw, ch)?;
    let mut canvas = RgbImage::from_pixel(cw, ch, edge_median(&image));
    imageops::replace(
        &mut canvas,
        &image,
        i64::from((cw - w) / 2),
        i64::from((ch - h) / 2),
    );
    Ok(canvas)
}

fn edge_median(image: &RgbImage) -> Rgb<u8> {
    let (w, h) = image.dimensions();
    let edge = (0..w)
        .flat_map(|x| [image[(x, 0)], image[(x, h - 1)]])
        .chain((0..h).flat_map(|y| [image[(0, y)], image[(w - 1, y)]]));
    let mut histogram = [[0u64; 256]; 3];
    for pixel in edge {
        for channel in 0..3 {
            histogram[channel][usize::from(pixel[channel])] += 1;
        }
    }
    let middle = u64::from(w) + u64::from(h);
    Rgb(histogram.map(|channel| {
        let mut cumulative = 0;
        let mut lower = None;
        for (value, count) in channel.into_iter().enumerate() {
            cumulative += count;
            if cumulative >= middle {
                lower.get_or_insert(value);
            }
            if cumulative > middle {
                return ((lower.unwrap_or(value) + value) as f64 / 2.0).round_ties_even() as u8;
            }
        }
        0
    }))
}

fn perspective(destination: Quad, w: u32, h: u32) -> Result<[f64; 8], &'static str> {
    let w = f64::from(w);
    let h = f64::from(h);
    let source = [[0.0, 0.0], [w, 0.0], [w, h], [0.0, h]];
    let mut matrix = [[0.0; 9]; 8];
    for (index, ([dx, dy], [sx, sy])) in destination.into_iter().zip(source).enumerate() {
        matrix[index * 2] = [dx, dy, 1.0, 0.0, 0.0, 0.0, -sx * dx, -sx * dy, sx];
        matrix[index * 2 + 1] = [0.0, 0.0, 0.0, dx, dy, 1.0, -sy * dx, -sy * dy, sy];
    }
    for column in 0..8 {
        let pivot = (column..8)
            .max_by(|&a, &b| matrix[a][column].abs().total_cmp(&matrix[b][column].abs()))
            .expect("nonempty pivot column");
        matrix.swap(column, pivot);
        let divisor = matrix[column][column];
        if divisor.abs() <= 1e-10 {
            return Err("模板透视参数无法求解");
        }
        for part in &mut matrix[column][column..] {
            *part /= divisor;
        }
        let reference = matrix[column];
        for (index, row) in matrix.iter_mut().enumerate() {
            if index == column {
                continue;
            }
            let scale = row[column];
            for (part, reference) in row[column..].iter_mut().zip(&reference[column..]) {
                *part -= scale * reference;
            }
        }
    }
    Ok(matrix.map(|row| row[8]))
}

fn transform_point([a, b, c, d, e, f, g, h]: [f64; 8], x: f64, y: f64) -> Point {
    let scale = g * x + h * y + 1.0;
    [(a * x + b * y + c) / scale, (d * x + e * y + f) / scale]
}

fn sample_bilinear(source: &RgbImage, x: f64, y: f64) -> [f32; 3] {
    let (w, h) = source.dimensions();
    if !(0.0..f64::from(w)).contains(&x) || !(0.0..f64::from(h)).contains(&y) {
        return [0.0; 3];
    }
    let x = (x - 0.5).clamp(0.0, f64::from(w - 1));
    let y = (y - 0.5).clamp(0.0, f64::from(h - 1));
    let (x0, y0) = (x.floor() as u32, y.floor() as u32);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (dx, dy) = (x.fract() as f32, y.fract() as f32);
    std::array::from_fn(|channel| {
        let top = f32::from(source[(x0, y0)][channel]) * (1.0 - dx)
            + f32::from(source[(x1, y0)][channel]) * dx;
        let bottom = f32::from(source[(x0, y1)][channel]) * (1.0 - dx)
            + f32::from(source[(x1, y1)][channel]) * dx;
        (top * (1.0 - dy) + bottom * dy).floor()
    })
}

#[cfg(test)]
#[test]
fn compose_disables_realism_for_document_paper_surface() {
    let source = RgbImage::from_fn(80, 100, |x, y| {
        if (x + y) % 10 < 2 {
            Rgb([30, 60, 180])
        } else {
            Rgb([252, 252, 252])
        }
    });
    let background = RgbImage::from_fn(120, 160, |x, y| {
        Rgb([
            (40 + x % 30) as u8,
            (45 + y % 30) as u8,
            (55 + (x + y) % 20) as u8,
        ])
    });
    let quad = [[15.0, 20.0], [105.0, 22.0], [103.0, 140.0], [17.0, 138.0]];

    let paper_off = compose(
        source.clone(),
        background.clone(),
        quad,
        Fit::Stretch,
        0,
        None,
        0,
        Surface::Paper,
    )
    .unwrap();
    let paper_on = compose(
        source.clone(),
        background.clone(),
        quad,
        Fit::Stretch,
        0,
        None,
        80,
        Surface::Paper,
    )
    .unwrap();
    assert_eq!(
        paper_off.as_raw(),
        paper_on.as_raw(),
        "document_paper surface must ignore realism_strength"
    );

    let screen_off = compose(
        source.clone(),
        background.clone(),
        quad,
        Fit::Stretch,
        0,
        None,
        0,
        Surface::Screen,
    )
    .unwrap();
    let screen_on = compose(
        source,
        background,
        quad,
        Fit::Stretch,
        0,
        None,
        80,
        Surface::Screen,
    )
    .unwrap();
    assert_ne!(
        screen_off.as_raw(),
        screen_on.as_raw(),
        "screen surface must keep applying realism_strength"
    );
}
