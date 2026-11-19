use base64::Engine as _;
use image::{ImageFormat, ImageReader, RgbImage, RgbaImage};
use serde_json::Value;
use std::io::Cursor;

pub(super) struct Layer(RgbaImage);

impl Layer {
    #[cfg(target_os = "macos")]
    pub(super) fn teacher(layer: RgbaImage) -> Self { Self(layer) }

    pub(super) fn load(value: &Value, width: u32) -> Result<Option<Self>, String> {
        if value.is_null() {
            return Ok(None);
        }
        let encoded = value
            .as_str()
            .filter(|text| text.len() <= 1_500_000)
            .ok_or("拼图文字图层过大，请减小字号或精简文字")?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "拼图文字图层无效")?;
        let reader = || ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Png);
        let (w, h) = reader()
            .into_dimensions()
            .map_err(|_| "无法读取拼图文字尺寸")?;
        if w != width || h == 0 || h > 8192 || u64::from(w) * u64::from(h) > 12_000_000 {
            return Err("拼图文字图层尺寸无效".into());
        }
        let image = reader()
            .decode()
            .map_err(|_| "无法读取拼图文字图层")?
            .into_rgba8();
        Ok(Some(Self(image)))
    }

    pub(super) fn draw(&self, target: &mut RgbImage, teacher: bool) {
        let height = i64::from(target.height());
        let layer_height = i64::from(self.0.height());
        let top = if teacher {
            (height * 1275 + 1280) / 2560 - layer_height / 2
        } else {
            height - (i64::from(target.width()) * 6 + 50) / 100 - layer_height
        };
        let start = (-top).max(0);
        let end = (height - top).min(layer_height);
        for y in start..end {
            let line = (y + top) as u32;
            for x in 0..target.width() {
                let source = self.0.get_pixel(x, y as u32);
                let alpha = u16::from(source[3]);
                if alpha == 0 {
                    continue;
                }
                let output = target.get_pixel_mut(x, line);
                for channel in 0..3 {
                    output[channel] = ((u16::from(source[channel]) * alpha
                        + u16::from(output[channel]) * (255 - alpha)
                        + 127)
                        / 255) as u8;
                }
            }
        }
    }
}

#[cfg(test)]
#[test]
fn rongjing_collage_text_layer_preserves_transparency_and_centers_teacher_title() {
    use image::{Rgb, Rgba};
    let mut layer = RgbaImage::new(100, 14);
    layer.put_pixel(32, 7, Rgba([240, 20, 0, 128]));
    let mut png = Cursor::new(Vec::new());
    layer.write_to(&mut png, ImageFormat::Png).unwrap();
    let encoded = base64::engine::general_purpose::STANDARD.encode(png.get_ref());
    let input = serde_json::json!(encoded);
    assert!(Layer::load(&input, 99).is_err());
    let layer = Layer::load(&input, 100).unwrap().unwrap();
    let mut output = RgbImage::from_pixel(100, 128, Rgb([20, 40, 60]));
    layer.draw(&mut output, true);
    assert_eq!(*output.get_pixel(32, 64), Rgb([130, 30, 30]));
    assert_eq!(*output.get_pixel(33, 64), Rgb([20, 40, 60]));
}
