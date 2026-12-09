use super::{order_points, Point, Quad};
use image::{imageops, RgbImage};

#[cfg(target_os = "macos")]
mod macos_vision;

const WORK_SIZE: u32 = 720;
const PAPER_INSET_RATIO: f64 = 0.03;

pub(crate) fn corners(input: &RgbImage, paper: bool) -> Option<Quad> {
    let (original_width, original_height) = input.dimensions();
    if original_width.min(original_height) < 32 {
        return None;
    }
    #[cfg(target_os = "macos")]
    if paper {
        if let Some(quad) = macos_vision::detect_document_corners(input) {
            return Some(inset_paper_quad(quad, original_width, original_height));
        }
    }
    corners_classic(input, paper)
}

fn corners_classic(input: &RgbImage, paper: bool) -> Option<Quad> {
    let (original_width, original_height) = input.dimensions();
    if original_width.min(original_height) < 32 {
        return None;
    }
    let scale = (f64::from(WORK_SIZE) / f64::from(original_width.max(original_height))).min(1.0);
    let width = (f64::from(original_width) * scale).round() as u32;
    let height = (f64::from(original_height) * scale).round() as u32;
    if width.min(height) < 16 {
        return None;
    }
    let small = imageops::resize(input, width, height, imageops::FilterType::Triangle);
    let width = width as usize;
    let height = height as usize;
    let gray: Vec<_> = small
        .pixels()
        .map(|pixel| {
            let [red, green, blue] = pixel.0.map(u16::from);
            ((red * 77 + green * 150 + blue * 29) >> 8) as u8
        })
        .collect();
    let whiteness: Vec<_> = small
        .pixels()
        .map(|pixel| {
            let max = pixel.0.into_iter().max().unwrap_or_default();
            let min = pixel.0.into_iter().min().unwrap_or_default();
            max.saturating_sub(if max == 0 {
                0
            } else {
                (255 * u16::from(max - min) / u16::from(max)) as u8
            })
        })
        .collect();
    let grid = Grid {
        width,
        height,
        gray: &gray,
        rgb: small.as_raw(),
    };
    let area = if paper { (0.15, 0.96) } else { (0.18, 0.67) };
    let mut best: Option<(f64, Quad)> = None;
    let mut consider = |quad, prior| {
        if let Some(score) = grid.score(quad, area, paper) {
            let score = score * prior;
            if best.as_ref().is_none_or(|(current, _)| score > *current) {
                best = Some((score, quad));
            }
        }
    };

    let gray_level = otsu(&gray);
    let families: Vec<(&[u8], Vec<u8>, bool)> = if paper {
        vec![
            (&whiteness, vec![otsu(&whiteness), 95, 125, 165, 200], true),
            (&gray, vec![gray_level, 100, 140, 180, 220], true),
        ]
    } else {
        vec![
            (&gray, vec![10, 20, 35, 50, 70, gray_level], false),
            (&gray, vec![gray_level, 135, 160, 190, 220], true),
        ]
    };
    let open_radii: Vec<usize> = if paper {
        let wide = (width.min(height) / 36).clamp(5, 14);
        vec![2, wide]
    } else {
        vec![2]
    };
    for (values, mut thresholds, bright) in families {
        thresholds.sort_unstable();
        thresholds.dedup();
        for threshold in thresholds {
            let mask = values
                .iter()
                .map(|value| u8::from((*value > threshold) == bright))
                .collect();
            let closed = grid.morph(mask, 2, true);
            let closed = grid.morph(closed, 2, false);
            for &open_radius in &open_radii {
                let opened = grid.morph(closed.clone(), open_radius, false);
                let opened = grid.morph(opened, open_radius, true);
                grid.components(opened, area, false, !paper && bright, &mut consider);
            }
        }
    }
    if paper {
        let block_radius = (width.min(height) / 14).clamp(12, 36);
        for values in [&whiteness, &gray] {
            for bias in [4i32, 10i32] {
                let mask = grid.adaptive_bright(values, block_radius, bias);
                let closed = grid.morph(mask, 2, true);
                let closed = grid.morph(closed, 2, false);
                for &open_radius in &open_radii {
                    let opened = grid.morph(closed.clone(), open_radius, false);
                    let opened = grid.morph(opened, open_radius, true);
                    grid.components(opened, area, false, false, &mut consider);
                }
            }
        }
    }
    let edges = grid.edges(paper);
    for threshold in [22, 40, 64] {
        let mask = edges
            .iter()
            .map(|value| u8::from(*value >= threshold))
            .collect();
        grid.components(grid.morph(mask, 1, true), area, true, false, &mut consider);
    }

    let (_, mut quad) = best?;
    let score = grid.score(quad, area, paper)?;
    if let Some(refined) = grid.refine(quad, paper) {
        if grid
            .score(refined, area, paper)
            .is_some_and(|refined_score| refined_score >= score * 0.98)
        {
            quad = refined;
        }
    }
    let sx = f64::from(original_width) / width as f64;
    let sy = f64::from(original_height) / height as f64;
    let scaled = quad.map(|[x, y]| {
        [
            (x * sx).clamp(0.0, f64::from(original_width - 1)),
            (y * sy).clamp(0.0, f64::from(original_height - 1)),
        ]
    });
    if paper {
        Some(inset_paper_quad(scaled, original_width, original_height))
    } else {
        Some(scaled)
    }
}

fn inset_paper_quad(quad: Quad, width: u32, height: u32) -> Quad {
    let center = quad.iter().fold([0.0; 2], |sum, point| {
        [sum[0] + point[0] / 4.0, sum[1] + point[1] / 4.0]
    });
    quad.map(|point| {
        let [x, y] = interpolate(point, center, PAPER_INSET_RATIO);
        [
            x.clamp(0.0, f64::from(width - 1)),
            y.clamp(0.0, f64::from(height - 1)),
        ]
    })
}

struct Grid<'a> {
    width: usize,
    height: usize,
    gray: &'a [u8],
    rgb: &'a [u8],
}

impl Grid<'_> {
    fn edges(&self, color: bool) -> Vec<u8> {
        let mut edges = vec![0; self.gray.len()];
        for y in 1..self.height - 1 {
            for x in 1..self.width - 1 {
                let p = y * self.width + x;
                if color {
                    let mut best = 0u8;
                    for c in 0..3 {
                        let dx = self.rgb[(p + 1) * 3 + c].abs_diff(self.rgb[(p - 1) * 3 + c]);
                        let dy = self.rgb[(p + self.width) * 3 + c]
                            .abs_diff(self.rgb[(p - self.width) * 3 + c]);
                        best = best.max(dx.saturating_add(dy));
                    }
                    edges[p] = best;
                } else {
                    let dx = self.gray[p + 1].abs_diff(self.gray[p - 1]);
                    let dy = self.gray[p + self.width].abs_diff(self.gray[p - self.width]);
                    edges[p] = dx.saturating_add(dy);
                }
            }
        }
        edges
    }

    fn adaptive_bright(&self, values: &[u8], radius: usize, bias: i32) -> Vec<u8> {
        let stride = self.width + 1;
        let mut sum = vec![0u64; stride * (self.height + 1)];
        for (y, row) in values.chunks_exact(self.width).enumerate() {
            let mut running = 0u64;
            for (x, &value) in row.iter().enumerate() {
                running += u64::from(value);
                sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + running;
            }
        }
        let mut out = vec![0u8; values.len()];
        for y in 0..self.height {
            let top = y.saturating_sub(radius);
            let bottom = (y + radius + 1).min(self.height);
            for x in 0..self.width {
                let left = x.saturating_sub(radius);
                let right = (x + radius + 1).min(self.width);
                let area = ((bottom - top) * (right - left)) as i64;
                let total = (sum[bottom * stride + right] + sum[top * stride + left]
                    - sum[top * stride + right]
                    - sum[bottom * stride + left]) as i64;
                let value = i64::from(values[y * self.width + x]);
                out[y * self.width + x] = u8::from(value * area > total + i64::from(bias) * area);
            }
        }
        out
    }

    fn morph(&self, mask: Vec<u8>, radius: usize, grow: bool) -> Vec<u8> {
        let stride = self.width + 1;
        let mut sum = vec![0u32; stride * (self.height + 1)];
        for (y, row) in mask.chunks_exact(self.width).enumerate() {
            let mut running = 0;
            for (x, value) in row.iter().enumerate() {
                running += u32::from(*value);
                sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + running;
            }
        }
        let mut out = mask;
        for y in 0..self.height {
            let top = y.saturating_sub(radius);
            let bottom = (y + radius + 1).min(self.height);
            for x in 0..self.width {
                let left = x.saturating_sub(radius);
                let right = (x + radius + 1).min(self.width);
                let count = sum[bottom * stride + right] + sum[top * stride + left]
                    - sum[top * stride + right]
                    - sum[bottom * stride + left];
                let enabled = if grow {
                    count > 0
                } else {
                    count as usize == (bottom - top) * (right - left)
                };
                out[y * self.width + x] = u8::from(enabled);
            }
        }
        out
    }

    fn components(
        &self,
        mut mask: Vec<u8>,
        area: (f64, f64),
        edges: bool,
        bright_screen: bool,
        visit: &mut impl FnMut(Quad, f64),
    ) {
        let mut queue = Vec::new();
        let mut boundary = Vec::new();
        for start in 0..mask.len() {
            if mask[start] != 1 {
                continue;
            }
            queue.clear();
            boundary.clear();
            mask[start] = 2;
            queue.push(start);
            let mut low = [self.width, self.height];
            let mut high = [0, 0];
            let mut next = 0;
            while let Some(&pixel) = queue.get(next) {
                next += 1;
                let x = pixel % self.width;
                let y = pixel / self.width;
                low = [low[0].min(x), low[1].min(y)];
                high = [high[0].max(x), high[1].max(y)];
                let neighbors = [
                    x.checked_sub(1).map(|_| pixel - 1),
                    (x + 1 < self.width).then_some(pixel + 1),
                    y.checked_sub(1).map(|_| pixel - self.width),
                    (y + 1 < self.height).then_some(pixel + self.width),
                ];
                let mut outside = false;
                for neighbor in neighbors {
                    match neighbor.map(|index| (index, mask[index])) {
                        Some((index, 1)) => {
                            mask[index] = 2;
                            queue.push(index);
                        }
                        None | Some((_, 0)) => outside = true,
                        _ => (),
                    }
                }
                if outside {
                    boundary.push([x as i32, y as i32]);
                }
            }
            let box_area = (high[0] + 1 - low[0]) * (high[1] + 1 - low[1]);
            let min = mask.len() as f64 * area.0;
            if box_area as f64 >= min
                && (edges || queue.len() as f64 >= min * 0.47)
                && boundary.len() >= 4
            {
                component_quads(&mut boundary, bright_screen, visit);
            }
        }
    }

    fn gray_at(&self, [x, y]: Point) -> f64 {
        let x = x.clamp(0.0, (self.width - 1) as f64);
        let y = y.clamp(0.0, (self.height - 1) as f64);
        let (ix, iy) = (x as usize, y as usize);
        let (x_next, y_next) = ((ix + 1).min(self.width - 1), (iy + 1).min(self.height - 1));
        let read = |x, y| f64::from(self.gray[y * self.width + x]);
        let blend = |a, b, amount| a + (b - a) * amount;
        blend(
            blend(read(ix, iy), read(x_next, iy), x.fract()),
            blend(read(ix, y_next), read(x_next, y_next), x.fract()),
            y.fract(),
        )
    }

    fn score(&self, quad: Quad, area: (f64, f64), paper: bool) -> Option<f64> {
        if quad
            .iter()
            .any(|&[x, y]| x < 0.0 || y < 0.0 || x >= self.width as f64 || y >= self.height as f64)
        {
            return None;
        }
        let ratio = (0..4)
            .map(|index| {
                let [x, y] = quad[index];
                let [a, b] = quad[(index + 1) % 4];
                x * b - y * a
            })
            .sum::<f64>()
            .abs()
            / (2 * self.width * self.height) as f64;
        if ratio < area.0 || ratio > area.1 {
            return None;
        }
        let aspect = (length(quad[0], quad[1]) + length(quad[2], quad[3]))
            / (length(quad[1], quad[2]) + length(quad[3], quad[0]));
        if !(if paper { 0.40..=2.5 } else { 1.03..=2.35 }).contains(&aspect) {
            return None;
        }

        let mut support = 0.0;
        let mut min_edge = f64::INFINITY;
        let mut weak_edges = 0usize;
        for index in 0..4 {
            let a = quad[index];
            let b = quad[(index + 1) % 4];
            let normal = normal(a, b);
            let mut total = 0.0;
            let mut hits = 0;
            let mut soft_hits = 0;
            for step in 0..20 {
                let here = interpolate(a, b, 0.10 + step as f64 * 0.80 / 19.0);
                let contrast = (-2..=2)
                    .map(|offset| self.contrast(here, normal, f64::from(offset), paper))
                    .fold(0.0, f64::max);
                hits += usize::from(contrast >= 12.0);
                soft_hits += usize::from(contrast >= 6.0);
                total += contrast;
            }
            if hits < 6 {
                if paper && weak_edges == 0 && soft_hits >= 4 && total / 20.0 >= 5.0 {
                    weak_edges += 1;
                } else {
                    return None;
                }
            }
            min_edge = min_edge.min(total / 20.0);
            support += total / 20.0;
        }
        let mut sum = 0.0;
        let mut squares = 0.0;
        for x in 1..8 {
            for y in 1..8 {
                let t = x as f64 / 8.0;
                let point = interpolate(
                    interpolate(quad[0], quad[1], t),
                    interpolate(quad[3], quad[2], t),
                    y as f64 / 8.0,
                );
                let value = self.gray_at(point);
                sum += value;
                squares += value * value;
            }
        }
        let average = sum / 49.0;
        let deviation = (squares / 49.0 - average * average).max(0.0).sqrt();
        if paper && average < 85.0 {
            return None;
        }
        let area_prior = if paper {
            if (0.35..=0.94).contains(&ratio) {
                1.0
            } else {
                let dist = if ratio < 0.35 {
                    0.35 - ratio
                } else {
                    ratio - 0.94
                };
                (-(dist / 0.25).powi(2)).exp().max(0.25)
            }
        } else {
            (-((ratio - 0.37) / 0.17).powi(2)).exp().max(0.16)
        };
        let texture = 1.0 + (deviation - 38.0).max(0.0) / 40.0;
        let band_penalty = if paper {
            let band_std = self.paper_edge_band_std(quad);
            1.0 + (band_std - 18.0).max(0.0) / 25.0
        } else {
            1.0
        };
        Some((support / 4.0 * 0.75 + min_edge * 0.25) * area_prior / (texture * band_penalty))
    }

    fn channel_at(&self, [x, y]: Point, channel: usize) -> f64 {
        let x = x.clamp(0.0, (self.width - 1) as f64);
        let y = y.clamp(0.0, (self.height - 1) as f64);
        let (ix, iy) = (x as usize, y as usize);
        let (x_next, y_next) = ((ix + 1).min(self.width - 1), (iy + 1).min(self.height - 1));
        let read = |x, y| f64::from(self.rgb[(y * self.width + x) * 3 + channel]);
        let blend = |a, b, amount| a + (b - a) * amount;
        blend(
            blend(read(ix, iy), read(x_next, iy), x.fract()),
            blend(read(ix, y_next), read(x_next, y_next), x.fract()),
            y.fract(),
        )
    }

    fn paper_edge_band_std(&self, quad: Quad) -> f64 {
        let center = quad.iter().fold([0.0; 2], |sum, point| {
            [sum[0] + point[0] / 4.0, sum[1] + point[1] / 4.0]
        });
        let band_px = (self.width.min(self.height) as f64 * 0.025).clamp(4.0, 14.0);
        let mut total_std = 0.0;
        let mut count_edges = 0usize;
        for index in 0..4 {
            let a = quad[index];
            let b = quad[(index + 1) % 4];
            let mut n = normal(a, b);
            let mid = interpolate(a, b, 0.5);
            if (center[0] - mid[0]) * n[0] + (center[1] - mid[1]) * n[1] < 0.0 {
                n = [-n[0], -n[1]];
            }
            let mut sum = 0.0;
            let mut squares = 0.0;
            let mut samples = 0usize;
            for step in 0..16 {
                let p = interpolate(a, b, 0.10 + step as f64 * 0.80 / 15.0);
                for d_step in 1..=3 {
                    let dist = band_px * (d_step as f64 / 3.0);
                    let q = shift(p, n, dist);
                    if q[0] >= 0.0
                        && q[1] >= 0.0
                        && q[0] < self.width as f64
                        && q[1] < self.height as f64
                    {
                        let value = self.gray_at(q);
                        sum += value;
                        squares += value * value;
                        samples += 1;
                    }
                }
            }
            if samples >= 6 {
                let mean = sum / samples as f64;
                let std = (squares / samples as f64 - mean * mean).max(0.0).sqrt();
                total_std += std;
                count_edges += 1;
            }
        }
        if count_edges == 0 {
            999.0
        } else {
            total_std / count_edges as f64
        }
    }

    fn contrast(&self, point: Point, normal: Point, offset: f64, color: bool) -> f64 {
        let p_pos = shift(point, normal, offset + 1.4);
        let p_neg = shift(point, normal, offset - 1.4);
        let gray_diff = (self.gray_at(p_pos) - self.gray_at(p_neg)).abs();
        if !color {
            return gray_diff;
        }
        let mut best = gray_diff;
        for c in 0..3 {
            best = best.max((self.channel_at(p_pos, c) - self.channel_at(p_neg, c)).abs());
        }
        best
    }

    fn refine(&self, quad: Quad, color: bool) -> Option<Quad> {
        let mut lines = [([0.0; 2], [0.0; 2]); 4];
        for index in 0..4 {
            let a = quad[index];
            let b = quad[(index + 1) % 4];
            let normal = normal(a, b);
            let mut samples = Vec::new();
            for i in 0..28 {
                let t = 0.12 + i as f64 / 27.0 * 0.76;
                let point = interpolate(a, b, t);
                let (contrast, offset) = (-6..=6)
                    .map(|offset| {
                        let offset = f64::from(offset) * 0.5;
                        (
                            self.contrast(point, normal, offset, color) - offset.abs() * 1.2,
                            offset,
                        )
                    })
                    .max_by(|a, b| a.0.total_cmp(&b.0))?;
                if contrast >= 12.0 {
                    samples.push((t, offset));
                }
            }
            if samples.len() < 8 {
                return None;
            }
            let (t_sum, offset_sum) = samples
                .iter()
                .fold((0.0, 0.0), |(x, y), &(t, offset)| (x + t, y + offset));
            let mean = (
                t_sum / samples.len() as f64,
                offset_sum / samples.len() as f64,
            );
            let (covariance, variance) =
                samples
                    .iter()
                    .fold((0.0, 0.0), |(cross, square), &(t, offset)| {
                        (
                            cross + (t - mean.0) * (offset - mean.1),
                            square + (t - mean.0).powi(2),
                        )
                    });
            let slope = covariance / variance;
            let start = mean.1 - slope * mean.0;
            lines[index] = (
                shift(a, normal, start.clamp(-3.5, 3.5)),
                shift(b, normal, (start + slope).clamp(-3.5, 3.5)),
            );
        }
        let mut refined = quad;
        for i in 0..4 {
            refined[i] = intersect(lines[(i + 3) % 4], lines[i])?;
            let [x, y] = refined[i];
            if x < 0.0
                || y < 0.0
                || x >= self.width as f64
                || y >= self.height as f64
                || (x - quad[i][0]).hypot(y - quad[i][1]) > 7.0
            {
                return None;
            }
        }
        order_points(refined).ok()
    }
}

fn otsu(values: &[u8]) -> u8 {
    let mut counts = [0u64; 256];
    for &value in values {
        counts[usize::from(value)] += 1;
    }
    let sum = counts
        .iter()
        .enumerate()
        .map(|(value, count)| value as u64 * count)
        .sum::<u64>();
    let (mut left_count, mut left_sum) = (0, 0);
    let mut best = (0.0, 0);
    for (value, count) in counts.iter().enumerate() {
        left_count += count;
        left_sum += value as u64 * count;
        let right_count = values.len() as u64 - left_count;
        if left_count == 0 || right_count == 0 {
            continue;
        }
        let separation =
            left_sum as f64 / left_count as f64 - (sum - left_sum) as f64 / right_count as f64;
        let variance = left_count as f64 * right_count as f64 * separation.powi(2);
        if variance > best.0 {
            best = (variance, value as u8);
        }
    }
    best.1
}

fn component_quads(
    boundary: &mut [[i32; 2]],
    bright_screen: bool,
    visit: &mut impl FnMut(Quad, f64),
) {
    let cross = |[x, y]: [i32; 2], [a, b]: [i32; 2], [c, d]: [i32; 2]| {
        (a - x) * (d - y) - (b - y) * (c - x)
    };
    boundary.sort_unstable();
    let mut hull = Vec::new();
    for pass in [false, true] {
        let floor = hull.len();
        for index in 0..boundary.len() {
            let point = boundary[if pass {
                boundary.len() - 1 - index
            } else {
                index
            }];
            while hull.len() >= floor + 2
                && cross(hull[hull.len() - 2], hull[hull.len() - 1], point) <= 0
            {
                hull.pop();
            }
            hull.push(point);
        }
        hull.pop();
    }
    let mut clipped = None;
    while hull.len() > 4 {
        if bright_screen && hull.len() == 5 {
            clipped = restore_clipped_corner(&hull);
        }
        let Some(index) = (0..hull.len()).min_by_key(|&i| {
            cross(
                hull[(i + hull.len() - 1) % hull.len()],
                hull[i],
                hull[(i + 1) % hull.len()],
            )
        }) else {
            return;
        };
        hull.remove(index);
    }
    let Ok(hull): Result<[[i32; 2]; 4], _> = hull.try_into() else {
        return;
    };
    if let Ok(quad) = order_points(hull.map(|point| point.map(f64::from))) {
        visit(quad, 1.0);
        if let Some((extra, stable)) = clipped {
            // The other three corners must agree with the direct estimate.
            let tolerance = length(quad[0], quad[2]) * 0.04;
            if stable
                .iter()
                .all(|&point| quad.iter().any(|&corner| length(point, corner) < tolerance))
            {
                visit(extra, 1.32);
            }
        }
    }
}

fn restore_clipped_corner(hull: &[[i32; 2]]) -> Option<(Quad, [Point; 3])> {
    let point = |index: usize| hull[index % 5].map(f64::from);
    let sides = [0, 1, 2, 3, 4].map(|index| length(point(index), point(index + 1)));
    let cut = (0..5).min_by(|&a, &b| sides[a].total_cmp(&sides[b]))?;
    let average = (sides.iter().sum::<f64>() - sides[cut]) / 4.0;
    if sides[cut] > 0.42 * average {
        return None;
    }
    let a = point(cut + 4);
    let b = point(cut + 2);
    let corner = intersect((a, point(cut)), (point(cut + 1), b))?;
    if length(corner, point(cut)).max(length(corner, point(cut + 1))) > average * 0.54 {
        return None;
    }
    let c = point(cut + 3);
    Some((order_points([corner, b, c, a]).ok()?, [a, b, c]))
}

fn length(a: Point, b: Point) -> f64 {
    (b[0] - a[0]).hypot(b[1] - a[1])
}

fn interpolate(a: Point, b: Point, t: f64) -> Point {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

fn shift(a: Point, unit: Point, distance: f64) -> Point {
    [a[0] + unit[0] * distance, a[1] + unit[1] * distance]
}

fn normal(a: Point, b: Point) -> Point {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let length = length(a, b);
    [-dy / length, dx / length]
}

fn intersect((a, b): (Point, Point), (c, d): (Point, Point)) -> Option<Point> {
    let u = [b[0] - a[0], b[1] - a[1]];
    let v = [d[0] - c[0], d[1] - c[1]];
    let determinant = u[0] * v[1] - u[1] * v[0];
    if determinant.abs() <= 1e-6 {
        return None;
    }
    let amount = ((c[0] - a[0]) * v[1] - (c[1] - a[1]) * v[0]) / determinant;
    Some(shift(a, u, amount))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn render_quad_image(width: u32, height: u32, bg: Rgb<u8>, fg: Rgb<u8>, quad: Quad) -> RgbImage {
        let inside = |x: f64, y: f64| {
            (0..4).all(|i| {
                let [ax, ay] = quad[i];
                let [bx, by] = quad[(i + 1) % 4];
                (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= 0.0
            })
        };
        RgbImage::from_fn(width, height, |x, y| {
            if inside(f64::from(x) + 0.5, f64::from(y) + 0.5) {
                fg
            } else {
                bg
            }
        })
    }

    fn assert_quad_close(actual: Quad, expected: Quad, tolerance: f64) {
        for (idx, (a, e)) in actual.iter().zip(expected.iter()).enumerate() {
            let dist = (a[0] - e[0]).hypot(a[1] - e[1]);
            assert!(
                dist <= tolerance,
                "corner {idx} mismatch: actual={a:?}, expected={e:?}, dist={dist:.2}"
            );
        }
    }

    #[test]
    fn paper_classic_detects_high_coverage_90_percent_and_insets() {
        let outer: Quad = [[30.0, 40.0], [570.0, 40.0], [570.0, 760.0], [30.0, 760.0]];
        let img = render_quad_image(600, 800, Rgb([45, 48, 52]), Rgb([218, 216, 212]), outer);
        let detected = corners_classic(&img, true).expect("high coverage paper must be detected");
        let expected = inset_paper_quad(outer, 600, 800);
        assert_quad_close(detected, expected, 10.0);
    }

    #[test]
    fn paper_classic_detects_dim_ambient_trapezoid() {
        // Asymmetric trapezoid (narrower top, wider bottom) with dim ambient paper gray ~105
        let outer: Quad = [[90.0, 70.0], [510.0, 80.0], [560.0, 730.0], [45.0, 720.0]];
        let img = render_quad_image(600, 800, Rgb([38, 40, 44]), Rgb([106, 105, 103]), outer);
        let detected = corners_classic(&img, true).expect("dim ambient paper must be detected");
        let expected = inset_paper_quad(outer, 600, 800);
        assert_quad_close(detected, expected, 12.0);
    }

    #[test]
    fn paper_classic_detects_cool_paper_on_warm_light_desk() {
        // Similar luminance (~185 vs ~198) but warm desk vs neutral white paper
        let outer: Quad = [[55.0, 60.0], [545.0, 65.0], [555.0, 740.0], [45.0, 735.0]];
        let img = render_quad_image(600, 800, Rgb([214, 186, 148]), Rgb([212, 214, 218]), outer);
        let detected = corners_classic(&img, true).expect("cool paper on warm light desk must be detected");
        let expected = inset_paper_quad(outer, 600, 800);
        assert_quad_close(detected, expected, 12.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn paper_macos_vision_preserves_top_bottom_orientation() {
        // Narrow top, wide bottom trapezoid to verify no vertical flip in CIImage -> Vision conversion
        let outer: Quad = [[120.0, 90.0], [480.0, 90.0], [550.0, 710.0], [50.0, 710.0]];
        let img = render_quad_image(600, 800, Rgb([50, 52, 56]), Rgb([225, 224, 220]), outer);
        let detected = corners(&img, true).expect("macOS Vision paper detection must succeed");
        let expected = inset_paper_quad(outer, 600, 800);
        assert_quad_close(detected, expected, 14.0);
        let top_width = detected[1][0] - detected[0][0];
        let bottom_width = detected[2][0] - detected[3][0];
        assert!(
            bottom_width > top_width + 60.0,
            "trapezoid orientation flipped: top_width={top_width:.1}, bottom_width={bottom_width:.1}"
        );
    }
}
