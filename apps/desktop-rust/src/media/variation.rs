use super::sample_bilinear;
use image::{Rgb, RgbImage};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Default)]
pub(crate) enum Level {
    #[default]
    None,
    Low,
    Medium,
    High,
}

impl Level {
    pub(crate) fn parse(value: &Value) -> Result<Self, &'static str> {
        match value.as_str() {
            None if value.is_null() => Ok(Self::None),
            Some("none") => Ok(Self::None),
            Some("low") => Ok(Self::Low),
            Some("medium") => Ok(Self::Medium),
            Some("high") => Ok(Self::High),
            _ => Err("批次差异化强度无效"),
        }
    }

    pub(crate) fn enabled(self) -> bool {
        !matches!(self, Self::None)
    }

    pub(crate) fn jpeg_quality(self, seed: u64) -> u8 {
        let steps = match self {
            Self::None => return 95,
            Self::Low => 2,
            Self::Medium => 3,
            Self::High => 6,
        };
        let mut random = Random(seed);
        (95 - steps + (random.next() % (steps as u64 * 2 + 1)) as i32).clamp(85, 100) as u8
    }

    pub(crate) fn render(self, mut source: RgbImage, seed: u64) -> RgbImage {
        let strength = match self {
            Self::None => return source,
            Self::Low => 0.5,
            Self::Medium => 1.0,
            Self::High => 2.0,
        };
        let mut random = Random(seed);
        let brightness = (1.0 + random.offset(0.03 * strength)) as f32;
        let contrast = (1.0 + random.offset(0.03 * strength)) as f32;
        let saturation = (1.0 + random.offset(0.04 * strength)) as f32;
        let zoom = 1.0 + random.offset(0.01 * strength);
        let scale = zoom.min(1.0 / zoom);
        let (sin, cos) = random.offset(0.3 * strength).to_radians().sin_cos();
        let sigma = (2.0 * strength) as f32;
        let (width, height) = source.dimensions();
        let mut sum = 0.0;
        for pixel in source.pixels_mut() {
            for channel in &mut pixel.0 {
                *channel = (f32::from(*channel) * brightness).clamp(0.0, 255.0) as u8;
            }
            sum += f64::from(luminance(pixel.0.map(f32::from)));
        }
        let mean = (sum / (f64::from(width) * f64::from(height))).round() as f32;
        for pixel in source.pixels_mut() {
            let tone = pixel.0.map(|channel| {
                (mean + (f32::from(channel) - mean) * contrast)
                    .clamp(0.0, 255.0)
                    .floor()
            });
            let gray = luminance(tone).round();
            pixel.0 =
                tone.map(|channel| (gray + (channel - gray) * saturation).clamp(0.0, 255.0) as u8);
        }
        let cx = f64::from(width) / 2.0;
        let cy = f64::from(height) / 2.0;
        RgbImage::from_fn(width, height, |x, y| {
            let dx = f64::from(x) + 0.5 - cx;
            let dy = f64::from(y) + 0.5 - cy;
            let from_x = dx * cos + dy * sin;
            let from_y = dy * cos - dx * sin;
            let color = if (-cx..cx).contains(&from_x) && (-cy..cy).contains(&from_y) {
                sample_bilinear(&source, cx + from_x * scale, cy + from_y * scale)
            } else {
                [0.0; 3]
            };
            Rgb(color.map(|channel| (channel + random.noise() * sigma).clamp(0.0, 255.0) as u8))
        })
    }
}

pub(crate) fn seed(key: &str, index: usize) -> u64 {
    let mut digest = Sha256::new();
    digest.update(key.as_bytes());
    digest.update((index as u64).to_le_bytes());
    u64::from_le_bytes(
        digest.finalize()[..8]
            .try_into()
            .expect("SHA-256 has eight bytes"),
    )
}

fn luminance([r, g, b]: [f32; 3]) -> f32 {
    0.299 * r + 0.587 * g + 0.114 * b
}

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E3779B97F4A7C15);
        let mut value = self.0;
        value = (value ^ (value >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        value = (value ^ (value >> 27)).wrapping_mul(0x94D049BB133111EB);
        value ^ (value >> 31)
    }

    fn offset(&mut self, range: f64) -> f64 {
        let unit = (self.next() >> 11) as f64 / (1u64 << 53) as f64;
        (unit * 2.0 - 1.0) * range
    }

    fn noise(&mut self) -> f32 {
        // Centered sum of four uniform bytes has standard deviation 147.8.
        let sum = (self.next() as u32)
            .to_le_bytes()
            .into_iter()
            .map(i32::from)
            .sum::<i32>();
        (sum - 510) as f32 / 147.8
    }
}

#[cfg(test)]
#[test]
fn rongjing_variation_uses_a_stable_seed_without_changing_canvas_size() {
    let image = RgbImage::from_fn(40, 32, |x, y| Rgb([x as u8 * 5, y as u8 * 5, 110]));
    assert_eq!(Level::None.render(image.clone(), seed("job", 0)), image);
    let first = Level::High.render(image.clone(), seed("job", 0));
    assert_eq!(first.dimensions(), image.dimensions());
    assert_ne!(first, image);
    assert_eq!(first, Level::High.render(image.clone(), seed("job", 0)));
    assert_ne!(first, Level::High.render(image, seed("job", 1)));
    assert_eq!(Level::None.jpeg_quality(0), 95);
    assert!((89..=100).contains(&Level::High.jpeg_quality(seed("job", 0))));
}
