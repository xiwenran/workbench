use super::{sample_bilinear, transform_point};
use image::{imageops, Rgb, RgbImage};

pub(super) fn prepare(mut image: RgbImage) -> RgbImage {
    let (width, height) = image.dimensions();
    let trim_x = ((width * 6) / 1000).max(2);
    let trim_y = ((height * 3) / 1000).max(1);
    if width > trim_x * 2 && height > trim_y * 2 {
        image = imageops::crop_imm(
            &image,
            trim_x,
            trim_y,
            width - trim_x * 2,
            height - trim_y * 2,
        )
        .to_image();
    }
    let (width, height) = image.dimensions();
    let band_x = ((width * 22) / 1000).max(4) as f32;
    let band_y = ((height * 22) / 1000).max(4) as f32;
    for (x, y, pixel) in image.enumerate_pixels_mut() {
        let edge_x = 1.0 - (x.min(width - x - 1) as f32 / band_x).min(1.0);
        let edge_y = 1.0 - (y.min(height - y - 1) as f32 / band_y).min(1.0);
        let value = pixel.0.map(f32::from);
        let gray = (1.0 - saturation(value) * 7.0) * (1.0 - (luma(value) - 188.0).abs() / 78.0);
        let fade = edge_x.max(edge_y) * gray.clamp(0.0, 1.0) * 0.42;
        pixel.0 = value.map(|channel| (channel * (1.0 - fade) + 255.0 * fade) as u8);
    }
    let mean = (image
        .pixels()
        .map(|pixel| luma(pixel.0.map(f32::from)).round() as u64)
        .sum::<u64>() as f64
        / (u64::from(width) * u64::from(height)) as f64)
        .round() as f32;
    for pixel in image.pixels_mut() {
        pixel.0 = pixel
            .0
            .map(|channel| (mean + (f32::from(channel) - mean) * 1.08).clamp(0.0, 255.0) as u8);
    }
    if width < 3 || height < 3 {
        return image;
    }
    let mut sharp = image.clone();
    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let pixel = image[(x, y)];
            let mut sum = pixel.0.map(|value| u32::from(value) * 4);
            for row in y - 1..=y + 1 {
                for column in x - 1..=x + 1 {
                    for (total, value) in sum.iter_mut().zip(image[(column, row)].0) {
                        *total += u32::from(value);
                    }
                }
            }
            sharp[(x, y)] = Rgb(core::array::from_fn(|channel| {
                let smooth = ((sum[channel] + 6) / 13) as f32;
                (smooth + (f32::from(pixel[channel]) - smooth) * 1.10).clamp(0.0, 255.0) as u8
            }));
        }
    }
    sharp
}

pub(super) struct Layer {
    origin: (u32, u32),
    color: RgbImage,
}

impl Layer {
    pub(super) fn new(
        source: &RgbImage,
        background: &RgbImage,
        transform: [f64; 8],
        bounds: [u32; 4],
    ) -> Self {
        let [left, top, right, bottom] = bounds;
        let left = left.saturating_sub(1);
        let top = top.saturating_sub(1);
        let right = (right + 1).min(background.width());
        let bottom = (bottom + 1).min(background.height());
        let noise = mono_noise();
        let color = RgbImage::from_fn(right - left, bottom - top, |x, y| {
            let (x, y) = (x + left, y + top);
            let [sx, sy] = transform_point(transform, f64::from(x) + 0.5, f64::from(y) + 0.5);
            let ink = sample_bilinear(source, sx, sy);
            let dark = 1.0 - luma(ink) / 255.0;
            let saturated = saturation(ink);
            let content = (dark * 2.2 + saturated * 1.25).clamp(0.0, 1.0).powf(0.72);
            let restore = (0.08 + saturated * 0.16 + dark * 0.08).clamp(0.0, 0.28) * content;
            let background = background[(x, y)];
            let grain = noise[((y % 512) * 512 + x % 512) as usize];
            Rgb(core::array::from_fn(|channel| {
                let multiply =
                    f32::from(background[channel]) * (0.08 + ink[channel] / 255.0 * 0.92);
                let shade =
                    multiply * (1.0 - restore) + ink[channel] * restore - channel as f32 + grain;
                ((shade - 128.0) * 0.985 + 128.0).clamp(0.0, 255.0) as u8
            }))
        });
        Self {
            origin: (left, top),
            color,
        }
    }

    pub(super) fn pixel(&self, x: u32, y: u32) -> [f32; 3] {
        let (x, y) = (x - self.origin.0, y - self.origin.1);
        // The old 0.12px paper defocus affects the immediate neighbor pixels only.
        let xs = [x.saturating_sub(1), x, (x + 1).min(self.color.width() - 1)];
        let ys = [y.saturating_sub(1), y, (y + 1).min(self.color.height() - 1)];
        let weights = [0.012, 0.976, 0.012];
        let mut sum = [0.0; 3];
        for (dy, y) in ys.into_iter().enumerate() {
            for (dx, x) in xs.into_iter().enumerate() {
                let pixel = self.color[(x, y)];
                for channel in 0..3 {
                    sum[channel] += f32::from(pixel[channel]) * weights[dx] * weights[dy];
                }
            }
        }
        sum.map(f32::round)
    }
}

pub(super) fn source_edge((width, height): (u32, u32), x: f64, y: f64) -> f32 {
    if !(0.0..f64::from(width)).contains(&x) || !(0.0..f64::from(height)).contains(&y) {
        return 0.0;
    }
    let fade_x = ((width * 8) / 1000).max(2) as f64;
    let fade_y = ((height * 8) / 1000).max(2) as f64;
    let x = (x - 0.5).clamp(0.0, f64::from(width - 1));
    let y = (y - 0.5).clamp(0.0, f64::from(height - 1));
    let edge = |x: f64, y: f64| {
        let u = x.min(f64::from(width - 1) - x) / fade_x;
        let v = y.min(f64::from(height - 1) - y) / fade_y;
        u.min(v).clamp(0.0, 1.0)
    };
    let (dx, dy) = (x.fract(), y.fract());
    let (x0, y0) = (x.floor(), y.floor());
    let (x1, y1) = (x.ceil(), y.ceil());
    let top = edge(x0, y0) * (1.0 - dx) + edge(x1, y0) * dx;
    let bottom = edge(x0, y1) * (1.0 - dx) + edge(x1, y1) * dx;
    (top * (1.0 - dy) + bottom * dy) as f32
}

fn mono_noise() -> &'static [f32] {
    static TILE: std::sync::OnceLock<Vec<f32>> = std::sync::OnceLock::new();
    TILE.get_or_init(|| {
        let mut seed = 17u64;
        let mut uniform = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            ((seed >> 11) as f64 + 0.5) / 9007199254740992.0
        };
        (0..512 * 512)
            .map(|_| {
                (0.75 * (-2.0 * uniform().ln()).sqrt() * (std::f64::consts::TAU * uniform()).cos())
                    as f32
            })
            .collect()
    })
}

fn luma([r, g, b]: [f32; 3]) -> f32 {
    0.299 * r + 0.587 * g + 0.114 * b
}

fn saturation([r, g, b]: [f32; 3]) -> f32 {
    (r.max(g).max(b) - r.min(g).min(b)) / 255.0
}
