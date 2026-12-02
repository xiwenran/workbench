use crate::{media::check_image_size, visual_catalog::preview_files};
use image::{
    codecs::webp::WebPEncoder, DynamicImage, ExtendedColorType, ImageEncoder, ImageFormat,
    ImageReader,
};
use serde_json::json;
use std::{error::Error, ffi::OsString, fs, io::Cursor, path::Path};

pub(crate) fn command(mut arguments: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(source), Some(output)) = (arguments.next(), arguments.next()) else {
        return Err("用法：--prepare-visual-previews <原样张目录> <新样张目录>".into());
    };
    if arguments.next().is_some() {
        return Err("样张参数数量无效".into());
    }
    let (count, input_bytes, output_bytes) = prepare(Path::new(&source), Path::new(&output))?;
    println!(
        "{}",
        json!({"count":count,"inputBytes":input_bytes,"outputBytes":output_bytes})
    );
    Ok(())
}

fn prepare(source: &Path, output: &Path) -> Result<(usize, u64, u64), Box<dyn Error>> {
    fs::create_dir(output)?;
    let mut input_bytes = 0;
    let mut output_bytes = 0;
    for name in preview_files() {
        let path = source.join(name);
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file() || metadata.len() > 32 * 1024 * 1024 {
            return Err(format!("样张文件类型或大小无效：{name}").into());
        }
        let source = fs::read(&path)?;
        let (width, height) =
            ImageReader::with_format(Cursor::new(&source), ImageFormat::Png).into_dimensions()?;
        check_image_size(width, height)?;
        let image = image::load_from_memory_with_format(&source, ImageFormat::Png)?;
        let webp = if requires_png(&source) {
            None
        } else {
            encode(image)?
        };
        let (file, payload) = match webp.as_deref().filter(|bytes| bytes.len() < source.len()) {
            Some(bytes) => (output.join(name).with_extension("webp"), bytes),
            None => (output.join(name), source.as_slice()),
        };
        fs::write(file, payload)?;
        input_bytes += source.len() as u64;
        output_bytes += payload.len() as u64;
    }
    Ok((preview_files().len(), input_bytes, output_bytes))
}

fn encode(image: DynamicImage) -> Result<Option<Vec<u8>>, image::ImageError> {
    let mut bytes = Vec::new();
    let writer = WebPEncoder::new_lossless(&mut bytes);
    match image {
        DynamicImage::ImageRgb8(rgb) => {
            writer.write_image(&rgb, rgb.width(), rgb.height(), ExtendedColorType::Rgb8)?
        }
        DynamicImage::ImageRgba8(rgba) => {
            writer.write_image(&rgba, rgba.width(), rgba.height(), ExtendedColorType::Rgba8)?
        }
        _ => return Ok(None),
    }
    Ok(Some(bytes))
}

fn requires_png(bytes: &[u8]) -> bool {
    let mut chunks = &bytes[8..];
    while let Some(header) = chunks.get(..8) {
        let Ok(len_bytes) = header[..4].try_into() else {
            return true;
        };
        let size = u32::from_be_bytes(len_bytes) as usize;
        let kind = &header[4..];
        if matches!(
            kind,
            b"iCCP" | b"gAMA" | b"cHRM" | b"sRGB" | b"cICP" | b"eXIf" | b"acTL" | b"pHYs"
        ) {
            return true;
        }
        if kind == b"IEND" {
            return false;
        }
        let Some(rest) = chunks.get(size.saturating_add(12)..) else {
            return true;
        };
        chunks = rest;
    }
    true
}
