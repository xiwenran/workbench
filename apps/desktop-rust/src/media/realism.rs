use super::{cross, Point, Quad};
use image::{imageops, GrayImage, Luma, Rgb, RgbImage};

const TILE: u32 = 512;

pub(super) struct Realism {
    bounds: [u32; 4],
    box_origin: (u32, u32),
    mask: GrayImage,
    light: Light,
    strength: f64,
}

enum Light {
    Textured {
        low: RgbImage,
        reference: [f64; 3],
    },
    Ring {
        x: f64,
        y: f64,
        cast: [f64; 3],
        ambient: f64,
    },
}

impl Realism {
    pub(super) fn prepare(
        background: &RgbImage,
        points: Quad,
        bounds: [u32; 4],
        strength: u8,
    ) -> Self {
        let [left, top, right, bottom] = bounds;
        let (width, height) = (right - left, bottom - top);
        let (x0, y0) = (left.saturating_sub(8), top.saturating_sub(8));
        let (x1, y1) = (
            (right + 8).min(background.width()),
            (bottom + 8).min(background.height()),
        );
        let mask = GrayImage::from_fn(x1 - x0, y1 - y0, |x, y| {
            Luma([
                if contains(&points, [(x + x0).into(), (y + y0).into()], 0.0) {
                    255
                } else {
                    0
                },
            ])
        });
        let mask = imageops::blur(&mask, 3.0);
        let inner_margin = f64::from(((width.min(height) / 50) | 1).max(3) / 2);
        let mut inner = Samples::default();
        for y in top..bottom {
            for x in left..right {
                if contains(&points, [x.into(), y.into()], inner_margin) {
                    inner.add(background[(x, y)]);
                }
            }
        }
        let light = if inner.count > 1000
            && inner.green as f64 <= inner.count as f64 * 0.6
            && inner.variance() >= 36.0
        {
            let reference = inner.mean().map(|channel| channel.max(8.0));
            let mut filled = RgbImage::from_fn(x1 - x0, y1 - y0, |x, y| {
                if contains(&points, [(x + x0).into(), (y + y0).into()], inner_margin) {
                    background[(x + x0, y + y0)]
                } else {
                    Rgb(reference.map(|channel| channel as u8))
                }
            });
            // Pad with the same reference color as the original full-frame low-pass filter.
            let sigma = f64::from(width.max(height)) * 0.08;
            let radius = (sigma.ceil() as u32).max(1);
            for _ in 0..3 {
                filled = box_pass(&filled, radius, Rgb(reference.map(|x| x as u8)));
            }
            Light::Textured {
                low: filled,
                reference,
            }
        } else {
            ring_light(background, points, bounds, &mask, (x0, y0))
        };
        Self {
            bounds,
            box_origin: (x0, y0),
            mask,
            light,
            strength: f64::from(strength) / 100.0,
        }
    }

    pub(super) fn apply(self, image: &mut RgbImage) {
        let (x0, y0) = self.box_origin;
        let [left, top, right, bottom] = self.bounds;
        let k = self.strength;
        let exposure = 1.0 - 0.06 * k;
        let black = 22.0 * k;
        let range = (255.0 - 45.0 * k) / 255.0;
        let transform = |x: u32, y: u32, pixel: Rgb<u8>| -> [f64; 3] {
            let m = f64::from(self.mask[(x, y)][0]) / 255.0;
            let light = match &self.light {
                Light::Textured { low, reference } => core::array::from_fn(|channel| {
                    1.0 + ((f64::from(low[(x, y)][channel]) / reference[channel]).clamp(0.65, 1.35)
                        - 1.0)
                        * k
                }),
                Light::Ring {
                    x: gx,
                    y: gy,
                    cast,
                    ambient,
                } => {
                    let u = (f64::from(x + x0) - f64::from(left)) / f64::from(right - left) - 0.5;
                    let v = (f64::from(y + y0) - f64::from(top)) / f64::from(bottom - top) - 0.5;
                    let radial = (4.0 * (u * u + v * v)).clamp(0.0, 1.0);
                    let plane = (1.0 + (gx * u + gy * v) * 0.2 * k)
                        * (1.0 + (ambient - 1.0) * k)
                        * (1.0 - 0.24 * k * radial);
                    cast.map(|ratio| plane * (1.0 + (ratio - 1.0).clamp(-0.035, 0.035) * k))
                }
            };
            core::array::from_fn(|channel| {
                black
                    + f64::from(pixel[channel])
                        * (1.0 + (light[channel] - 1.0) * m)
                        * exposure
                        * range
            })
        };
        let blurred = if 0.9 * k > 0.05 {
            let out = RgbImage::from_fn(self.mask.width(), self.mask.height(), |x, y| {
                Rgb(transform(x, y, image[(x + x0, y + y0)]).map(|v| v.clamp(0.0, 255.0) as u8))
            });
            Some(imageops::blur(&out, (0.9 * k) as f32))
        } else {
            None
        };
        let noise = noise_tile();
        for y in 0..self.mask.height() {
            for x in 0..self.mask.width() {
                let m = f64::from(self.mask[(x, y)][0]) / 255.0;
                if m == 0.0 {
                    continue;
                }
                let adjusted = match &blurred {
                    Some(out) => out[(x, y)].0.map(f64::from),
                    None => transform(x, y, image[(x + x0, y + y0)]),
                };
                let amplitude = 7.0 * k * (1.0 - (luma(adjusted) / 255.0).clamp(0.0, 1.0) * 0.6);
                let noise = noise[((y % TILE) * TILE + x % TILE) as usize];
                let pixel = &mut image[(x + x0, y + y0)];
                for channel in 0..3 {
                    pixel[channel] = (f64::from(pixel[channel]) * (1.0 - m)
                        + (adjusted[channel] + f64::from(noise[channel]) * amplitude) * m)
                        .clamp(0.0, 255.0) as u8;
                }
            }
        }
    }
}

fn contains(points: &Quad, position: Point, margin: f64) -> bool {
    (0..4).all(|index| {
        let a = points[index];
        let b = points[(index + 1) % 4];
        cross(a, b, position) >= margin * ((a[0] - b[0]).abs() + (a[1] - b[1]).abs())
    })
}

fn luma([r, g, b]: [f64; 3]) -> f64 {
    0.299 * r + 0.587 * g + 0.114 * b
}

#[derive(Default)]
struct Samples {
    count: u64,
    green: u64,
    rgb: [f64; 3],
    luminance: f64,
    square: f64,
}

impl Samples {
    fn add(&mut self, pixel: Rgb<u8>) {
        self.count += 1;
        let channels = pixel.0.map(f64::from);
        for (sum, channel) in self.rgb.iter_mut().zip(channels) {
            *sum += channel;
        }
        if channels[1] > 1.3 * channels[0] && channels[1] > 1.3 * channels[2] {
            self.green += 1;
        }
        let value = luma(channels);
        self.luminance += value;
        self.square += value * value;
    }

    fn mean(&self) -> [f64; 3] {
        self.rgb.map(|sum| sum / self.count.max(1) as f64)
    }

    fn variance(&self) -> f64 {
        let count = self.count.max(1) as f64;
        self.square / count - (self.luminance / count).powi(2)
    }
}

fn ring_light(
    background: &RgbImage,
    points: Quad,
    [left, top, right, bottom]: [u32; 4],
    mask: &GrayImage,
    (x0, y0): (u32, u32),
) -> Light {
    let center = points.iter().fold([0.0; 2], |[x, y], point| {
        [x + point[0] / 4.0, y + point[1] / 4.0]
    });
    let scale = |factor: f64| {
        points.map(|[x, y]| {
            [
                center[0] + (x - center[0]) * factor,
                center[1] + (y - center[1]) * factor,
            ]
        })
    };
    let inner = scale(1.02);
    let outer = scale(1.25);
    let mut ring = Samples::default();
    let mut normal = [[0.0; 4]; 3];
    let (mut ambient_sum, mut ambient_count) = (0.0, 0u64);
    for (x, y, pixel) in background.enumerate_pixels() {
        let position = [x.into(), y.into()];
        let value = luma(pixel.0.map(f64::from));
        if x < x0
            || y < y0
            || x - x0 >= mask.width()
            || y - y0 >= mask.height()
            || mask[(x - x0, y - y0)][0] < 128
        {
            ambient_sum += value;
            ambient_count += 1;
        }
        if contains(&outer, position, 0.0) && !contains(&inner, position, 0.0) {
            ring.add(*pixel);
            let coordinates = [
                (position[0] - f64::from(left)) / f64::from(right - left),
                (position[1] - f64::from(top)) / f64::from(bottom - top),
                1.0,
            ];
            for i in 0..3 {
                for j in 0..3 {
                    normal[i][j] += coordinates[i] * coordinates[j];
                }
                normal[i][3] += coordinates[i] * value;
            }
        }
    }
    let ambient = if ambient_count > 1000 {
        ((ambient_sum / ambient_count as f64).max(1.0) / 105.0)
            .powf(0.45)
            .clamp(0.68, 1.06)
    } else {
        1.0
    };
    if ring.count >= 500 {
        if let Some([x, y, _]) = solve(normal) {
            let base = (ring.luminance / ring.count as f64).max(12.0);
            let mean = ring.mean();
            let gray = (mean.iter().sum::<f64>() / 3.0).max(1.0);
            return Light::Ring {
                x: (x / base).clamp(-1.0, 1.0),
                y: (y / base).clamp(-1.0, 1.0),
                cast: mean.map(|channel| channel / gray),
                ambient,
            };
        }
    }
    Light::Ring {
        x: 0.0,
        y: 0.0,
        cast: [1.0; 3],
        ambient,
    }
}

fn solve(mut system: [[f64; 4]; 3]) -> Option<[f64; 3]> {
    for col in 0..3 {
        let pivot =
            (col..3).max_by(|a, b| system[*a][col].abs().total_cmp(&system[*b][col].abs()))?;
        if system[pivot][col].abs() < 1e-8 {
            return None;
        }
        system.swap(col, pivot);
        let scale = system[col][col];
        for entry in &mut system[col][col..] {
            *entry /= scale;
        }
        for row in 0..3 {
            if row == col {
                continue;
            }
            let factor = system[row][col];
            for k in col..4 {
                system[row][k] -= factor * system[col][k];
            }
        }
    }
    Some(system.map(|row| row[3]))
}

fn box_pass(input: &RgbImage, radius: u32, outside: Rgb<u8>) -> RgbImage {
    let pass = |image: &RgbImage, horizontal: bool| {
        let (length, lines) = if horizontal {
            image.dimensions()
        } else {
            (image.height(), image.width())
        };
        let mut result = RgbImage::new(image.width(), image.height());
        let size = radius * 2 + 1;
        for line in 0..lines {
            let mut sums = outside.0.map(|c| u32::from(c) * radius);
            let read = |column: i64| {
                if column < 0 || column >= i64::from(length) {
                    return outside;
                }
                let column = column as u32;
                if horizontal {
                    image[(column, line)]
                } else {
                    image[(line, column)]
                }
            };
            for column in 0..=radius {
                for (sum, c) in sums.iter_mut().zip(read(column.into()).0) {
                    *sum += u32::from(c);
                }
            }
            for column in 0..length {
                let pixel = Rgb(sums.map(|sum| ((sum + size / 2) / size) as u8));
                if horizontal {
                    result[(column, line)] = pixel;
                } else {
                    result[(line, column)] = pixel;
                }
                let old = read(i64::from(column) - i64::from(radius));
                let next = read(i64::from(column) + i64::from(radius) + 1);
                for channel in 0..3 {
                    sums[channel] += u32::from(next[channel]);
                    sums[channel] -= u32::from(old[channel]);
                }
            }
        }
        result
    };
    pass(&pass(input, true), false)
}

fn noise_tile() -> &'static [[f32; 3]] {
    static NOISE: std::sync::OnceLock<Vec<[f32; 3]>> = std::sync::OnceLock::new();
    NOISE.get_or_init(|| {
        let mut state = 20260728u64;
        let mut uniform = || {
            state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut value = state;
            value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (((value ^ (value >> 31)) >> 11) as f64 + 0.5) / 9007199254740992.0
        };
        (0..TILE * TILE)
            .map(|_| {
                let rgb: [f32; 3] = core::array::from_fn(|_| {
                    ((-2.0 * uniform().ln()).sqrt() * (std::f64::consts::TAU * uniform()).cos())
                        as f32
                });
                let shared = (rgb[0] + rgb[1] + rgb[2]) / 3.0 * 0.45 * 1.7;
                rgb.map(|channel| shared + channel * 0.55)
            })
            .collect()
    })
}
