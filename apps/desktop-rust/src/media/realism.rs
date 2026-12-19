use super::{perspective, transform_point, Point, Quad};
use image::{Rgb, RgbImage};

pub(super) struct Realism {
    origin: (u32, u32),
    width: u32,
    height: u32,
    gain_bias: Vec<([f32; 3], [f32; 3])>,
}

impl Realism {
    pub(super) fn prepare(
        background: &RgbImage,
        points: Quad,
        bounds: [u32; 4],
        strength: u8,
    ) -> Self {
        let [left, top, right, bottom] = bounds;
        let width = right.saturating_sub(left).max(1);
        let height = bottom.saturating_sub(top).max(1);
        let k = f64::from(strength.min(100)) / 100.0;

        let uv_matrix =
            perspective(points, 1000, 1000).unwrap_or([1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0]);
        let top_w = hypot_pt(points[0], points[1]);
        let bot_w = hypot_pt(points[3], points[2]);
        let left_h = hypot_pt(points[0], points[3]);
        let right_h = hypot_pt(points[1], points[2]);
        let screen_w = ((top_w + bot_w) * 0.5).max(16.0);
        let screen_h = ((left_h + right_h) * 0.5).max(16.0);
        let bezel_scale = (screen_w / 1240.0).clamp(0.35, 3.2);

        // Adaptive ~3.9px pitch so 1440/1920/2560/3840 outputs share natural LCD fabric grain
        let freq_grid_u = (screen_w / 3.9).clamp(24.0, 480.0) + 0.37;
        let freq_grid_v = (screen_h / 3.9).clamp(16.0, 280.0) + 0.31;

        let center = points.iter().fold([0.0; 2], |[cx, cy], p| {
            [cx + p[0] * 0.25, cy + p[1] * 0.25]
        });
        let edges: [([f64; 2], [f64; 2]); 4] = core::array::from_fn(|i| {
            let a = points[i];
            let b = points[(i + 1) % 4];
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let len = dx.hypot(dy).max(1e-6);
            let mut nx = -dy / len;
            let mut ny = dx / len;
            if (center[0] - a[0]) * nx + (center[1] - a[1]) * ny < 0.0 {
                nx = -nx;
                ny = -ny;
            }
            (a, [nx, ny])
        });

        let edge_distances = |px: f64, py: f64| -> (f64, f64) {
            let d0 = (px - edges[0].0[0]) * edges[0].1[0] + (py - edges[0].0[1]) * edges[0].1[1];
            let d1 = (px - edges[1].0[0]) * edges[1].1[0] + (py - edges[1].0[1]) * edges[1].1[1];
            let d2 = (px - edges[2].0[0]) * edges[2].1[0] + (py - edges[2].0[1]) * edges[2].1[1];
            let d3 = (px - edges[3].0[0]) * edges[3].1[0] + (py - edges[3].0[1]) * edges[3].1[1];
            (d0, d1.min(d2).min(d3))
        };

        // Sample inner non-greenscreen surface for smooth ambient reflection extraction
        let core_inset = (4.0 * bezel_scale).max(2.0);
        let mut inner = Samples::default();
        for y in top..bottom {
            for x in left..right {
                let (dt, do_) = edge_distances(f64::from(x) + 0.5, f64::from(y) + 0.5);
                if dt.min(do_) > core_inset {
                    inner.add(background[(x, y)]);
                }
            }
        }

        let extracted_low = if inner.count >= 64
            && (inner.green as f64) <= (inner.count as f64) * 0.6
        {
            let mean = inner.mean().map(|c| c.max(8.0));
            let mean_rgb = Rgb(mean.map(|c| c.round().clamp(0.0, 255.0) as u8));
            let mut filled = RgbImage::from_fn(width, height, |lx, ly| {
                let gx = lx + left;
                let gy = ly + top;
                let (dt, do_) = edge_distances(f64::from(gx) + 0.5, f64::from(gy) + 0.5);
                if dt.min(do_) > core_inset {
                    background[(gx, gy)]
                } else {
                    mean_rgb
                }
            });
            let radius = ((width.max(height) as f64 * 0.045).ceil() as u32).max(2);
            for _ in 0..2 {
                filled = box_pass(&filled, radius, mean_rgb);
            }
            Some((filled, mean))
        } else {
            None
        };

        // Layer 1 pure-attenuation white balance W_c in (0, 1]
        let wb = [1.0, 1.0 - 0.010 * k, 1.0 - 0.024 * k];
        let phases = [0.0_f64, 1.55, 3.10];
        let moire_amp = [0.056 * k, 0.036 * k, 0.058 * k];
        let grid_amp = 0.068 * k;

        let mut gain_bias = Vec::with_capacity((width * height) as usize);
        for ly in 0..height {
            let gy = ly + top;
            let py = f64::from(gy) + 0.5;
            for lx in 0..width {
                let gx = lx + left;
                let px = f64::from(gx) + 0.5;
                let [u_raw, v_raw] = transform_point(uv_matrix, px, py);
                let u = (u_raw / 1000.0).clamp(0.0, 1.0);
                let v = (v_raw / 1000.0).clamp(0.0, 1.0);

                // Layer 1: Emissive corner backlight uniformity (mild 3.5%, replaces old 24% dark ring)
                let r2 = (4.0 * ((u - 0.5).powi(2) + (v - 0.5).powi(2))).clamp(0.0, 1.2);
                let g_vig = 1.0 - 0.035 * k * r2;

                // Layer 2: Glass diffuse reflection R_c -> Bias (with deterministic micro sensor grain)
                let diag = u * 0.72 + v * 0.88 - 0.50;
                let base_refl = 0.016 + 0.034 * (-diag * diag / 0.17).exp();
                let hash =
                    ((gx.wrapping_mul(73_856_093)) ^ (gy.wrapping_mul(19_349_663))) & 0xFF;
                let grain = (f64::from(hash) / 255.0) * (0.007 * k);
                let refl_rgb: [f64; 3] = match &extracted_low {
                    Some((low, mean)) => {
                        let p = low[(lx, ly)].0;
                        core::array::from_fn(|c| {
                            let rel = (f64::from(p[c]) / mean[c] - 1.0).clamp(-0.08, 0.14);
                            ((base_refl + rel * 0.40) * k + grain).clamp(0.0, 0.11)
                        })
                    }
                    None => [((base_refl * k) + grain).clamp(0.0, 0.11); 3],
                };

                // Layer 3: Strong-capture curved chromatic moire + subpixel LCD fabric matrix
                let grid_u = (std::f64::consts::PI * u * freq_grid_u).sin().powi(2);
                let grid_v = (std::f64::consts::PI * v * freq_grid_v).sin().powi(2);
                let m_grid = 0.58 * grid_u + 0.42 * grid_v;

                let du = u - 0.44;
                let dv = v - 0.46;
                let rho2 = du * du + 0.72 * dv * dv;
                let phi1 = std::f64::consts::TAU
                    * (6.2 * u + 2.7 * v + 5.4 * rho2 + 1.8 * du * dv);
                let phi2 = std::f64::consts::TAU
                    * (-0.38 * 6.2 * u
                        + 1.45 * 2.7 * v
                        + 0.75 * 5.4 * (du * du - 0.5 * dv * dv));
                let env =
                    0.45 + 0.55 * (-((u - 0.56).powi(2) + (v - 0.48).powi(2)) / 0.32).exp();

                // Layer 4: Physical recessed black-bezel inner shadow
                let (d_top, d_other) = edge_distances(px, py);
                let top_shade =
                    0.16 * k * (-d_top.clamp(0.0, 30.0 * bezel_scale) / (2.4 * bezel_scale)).exp();
                let side_shade = 0.095
                    * k
                    * (-d_other.clamp(0.0, 30.0 * bezel_scale) / (2.0 * bezel_scale)).exp();
                let g_bezel = (1.0 - top_shade.max(side_shade)).clamp(0.72, 1.0);

                let gain: [f32; 3] = core::array::from_fn(|c| {
                    let w1 = 0.5 + 0.5 * (phi1 + phases[c]).cos();
                    let w2 = 0.5 + 0.5 * (phi2 - 0.65 * phases[c]).cos();
                    let m_moire = env * (0.68 * w1 + 0.32 * w2);
                    let g_lcd = (1.0 - grid_amp * m_grid - moire_amp[c] * m_moire).clamp(0.72, 1.0);
                    let g_all = (wb[c] * g_vig * g_lcd * g_bezel).clamp(0.0, 1.0);
                    (g_all * (1.0 - refl_rgb[c])) as f32
                });
                let bias: [f32; 3] = core::array::from_fn(|c| (255.0 * refl_rgb[c]) as f32);
                gain_bias.push((gain, bias));
            }
        }

        Self {
            origin: (left, top),
            width,
            height,
            gain_bias,
        }
    }

    #[inline]
    pub(super) fn transform_pixel(&self, x: u32, y: u32, sample: [f32; 3]) -> [f32; 3] {
        let lx = x.saturating_sub(self.origin.0);
        let ly = y.saturating_sub(self.origin.1);
        if lx >= self.width || ly >= self.height {
            return sample;
        }
        let (gain, bias) = self.gain_bias[(ly * self.width + lx) as usize];
        core::array::from_fn(|c| (sample[c] * gain[c] + bias[c]).clamp(0.0, 255.0))
    }
}

fn hypot_pt(a: Point, b: Point) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

#[derive(Default)]
struct Samples {
    count: u64,
    green: u64,
    rgb: [f64; 3],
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
    }

    fn mean(&self) -> [f64; 3] {
        self.rgb.map(|sum| sum / self.count.max(1) as f64)
    }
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

#[cfg(test)]
mod tests {
    use crate::media::{compose, Fit, Surface};
    use image::{Rgb, RgbImage};

    #[test]
    fn emissive_screen_keeps_white_bright_under_dark_room_and_shades_top_bezel() {
        let quad = [[24.0, 30.0], [296.0, 32.0], [294.0, 192.0], [26.0, 190.0]];
        let bg = RgbImage::from_fn(320, 240, |x, y| {
            if (24..=295).contains(&x) && (30..=191).contains(&y) {
                Rgb([210, 212, 216])
            } else {
                Rgb([24, 24, 26])
            }
        });
        let white_slide = RgbImage::from_pixel(320, 180, Rgb([255, 255, 255]));
        let out = compose(
            white_slide,
            bg,
            quad,
            Fit::Stretch,
            0,
            None,
            70,
            Surface::Screen,
        )
        .unwrap();

        let mut center_sum = 0.0;
        let mut center_n = 0u32;
        for y in 85..140 {
            for x in 100..220 {
                let p = out[(x, y)].0.map(f64::from);
                center_sum += 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
                center_n += 1;
            }
        }
        let center_luma = center_sum / f64::from(center_n);
        assert!(
            center_luma >= 238.0,
            "emissive screen center white must stay bright (>=238), got {center_luma:.2}"
        );

        let mut bezel_sum = 0.0;
        let mut bezel_n = 0u32;
        for x in 110..210 {
            let p = out[(x, 32)].0.map(f64::from);
            bezel_sum += 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
            bezel_n += 1;
        }
        let bezel_luma = bezel_sum / f64::from(bezel_n);
        assert!(
            bezel_luma + 6.0 < center_luma,
            "top bezel inner shadow should darken top edge: bezel={bezel_luma:.2}, center={center_luma:.2}"
        );
    }

    #[test]
    fn compose_is_monotonic_and_isomorphic_with_video_gain_bias() {
        let quad = [[20.0, 24.0], [220.0, 26.0], [218.0, 148.0], [22.0, 146.0]];
        for is_green in [false, true] {
            let bg = RgbImage::from_fn(240, 180, |x, y| {
                if (20..=219).contains(&x) && (24..=147).contains(&y) {
                    if is_green {
                        Rgb([12, 224, 18])
                    } else {
                        Rgb([208, 210, 214])
                    }
                } else {
                    Rgb([22, 22, 25])
                }
            });
            let black = RgbImage::from_pixel(200, 120, Rgb([0, 0, 0]));
            let white = RgbImage::from_pixel(200, 120, Rgb([255, 255, 255]));
            let slide = RgbImage::from_fn(200, 120, |x, y| {
                Rgb([
                    ((x * 3 + y) % 256) as u8,
                    ((x + y * 5) % 256) as u8,
                    ((255 - x % 200) % 256) as u8,
                ])
            });

            let bias = compose(black, bg.clone(), quad, Fit::Stretch, 0, None, 70, Surface::Screen)
                .unwrap();
            let hi = compose(white, bg.clone(), quad, Fit::Stretch, 0, None, 70, Surface::Screen)
                .unwrap();
            for (b, w) in bias.as_raw().iter().zip(hi.as_raw().iter()) {
                assert!(w >= b, "monotonicity violated: white={w} < black={b}");
            }

            let mid_src = RgbImage::from_pixel(200, 120, Rgb([128, 128, 128]));
            let mid_out =
                compose(mid_src, bg.clone(), quad, Fit::Stretch, 0, None, 70, Surface::Screen)
                    .unwrap();
            let direct = compose(
                slide.clone(),
                bg,
                quad,
                Fit::Stretch,
                0,
                None,
                70,
                Surface::Screen,
            )
            .unwrap();
            // Verify RGB chromatic moire variation & pixel-level video gain/bias isomorphism
            let mut rb_diffs = 0u32;
            for y in 40..130 {
                for x in 40..200 {
                    let p = hi[(x, y)].0;
                    if p[0] != p[2] {
                        rb_diffs += 1;
                    }
                    for c in 0..3 {
                        let b = bias[(x, y)][c];
                        let w = hi[(x, y)][c];
                        let gain = w - b;
                        let reconstructed =
                            (((128u16 * u16::from(gain) + 127) / 255) + u16::from(b)) as u8;
                        assert!(
                            mid_out[(x, y)][c].abs_diff(reconstructed) <= 1,
                            "affine gain/bias mismatch at ({x},{y}) ch {c}: mid={}, recon={reconstructed}",
                            mid_out[(x, y)][c]
                        );
                        let d = direct[(x, y)][c];
                        assert!(
                            d >= b.saturating_sub(1) && d <= w.saturating_add(1),
                            "direct output {d} must lie within [bias={b}, white={w}]"
                        );
                    }
                }
            }
            assert!(rb_diffs > 100, "chromatic moire should modulate RGB channels");
            assert_eq!(direct[(2, 2)], Rgb([22, 22, 25]));
        }
    }
}
