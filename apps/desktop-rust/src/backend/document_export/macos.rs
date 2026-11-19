use super::{check_running, office_package, run_tool, Format, StopToken, MAX_BYTES};
use image::{ImageFormat, RgbaImage};
use std::ffi::{c_char, c_void, CString};
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[path = "office_staging.rs"]
mod office_staging;

pub(super) const POWERPOINT: &str = "ppt_mac";
pub(super) const WORD: &str = "word_mac";

pub(super) fn installed() -> Result<super::conversion::Installed, String> {
    let candidate = PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice");
    Ok(super::conversion::Installed {
        powerpoint: Path::new("/Applications/Microsoft PowerPoint.app").is_dir(),
        word: Path::new("/Applications/Microsoft Word.app").is_dir(),
        libreoffice: super::conversion::installed_executable(candidate),
    })
}

pub(super) fn preserve_quarantine(source: &File, copy: &File) -> Result<(), String> {
    apply_quarantine(copy, quarantine(source)?.as_deref())
}

pub(super) fn quarantine(source: &File) -> Result<Option<Vec<u8>>, String> {
    let attribute = c"com.apple.quarantine";
    let mut value = [0u8; 4096];
    let size = unsafe {
        libc::fgetxattr(
            source.as_raw_fd(),
            attribute.as_ptr(),
            value.as_mut_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    if size < 0 {
        return if io::Error::last_os_error().raw_os_error() == Some(libc::ENOATTR) {
            Ok(None)
        } else {
            Err("无法读取资料的 macOS 下载来源标记".into())
        };
    }
    Ok(Some(value[..size as usize].to_vec()))
}

pub(super) fn apply_quarantine(copy: &File, value: Option<&[u8]>) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    let attribute = c"com.apple.quarantine";
    let status = unsafe {
        libc::fsetxattr(
            copy.as_raw_fd(),
            attribute.as_ptr(),
            value.as_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    if status != 0 {
        return Err("无法保留资料的 macOS 下载来源标记".into());
    }
    Ok(())
}

pub(super) fn convert_office(
    input: &Path,
    output: &Path,
    format: Format,
    stop: &StopToken,
) -> Result<(), String> {
    let (name, script) = match format {
        Format::PowerPoint => ("PowerPoint", include_str!("powerpoint.applescript")),
        Format::Word => ("Word", include_str!("word.applescript")),
        Format::Pdf => return Err("PDF 无需 Office 转换".into()),
    };
    if !Path::new("/Applications")
        .join(format!("Microsoft {name}.app"))
        .is_dir()
    {
        return Err(format!("未在「应用程序」中找到 Microsoft {name}"));
    }
    let safe_input = office_package::write_macro_free_copy(input, format)?;
    let original = File::open(input).map_err(|_| "无法读取 Office 下载来源标记")?;
    let safe_file = File::options()
        .write(true)
        .open(&safe_input)
        .map_err(|_| "无法保留 Office 下载来源标记")?;
    preserve_quarantine(&original, &safe_file)?;
    drop(safe_file);
    let invoke = |source: &Path, pdf: &Path| {
        let mut command = Command::new("/usr/bin/osascript");
        command
            .args(["-e", script])
            .arg(source)
            .arg(pdf)
            .arg(source.file_name().ok_or("Office 资料名称无效")?);
        check_running(stop)?;
        run_tool(
            command,
            &format!("{name} 导出 PDF"),
            Duration::from_secs(930),
        )
        .map(|_| ())
    };
    if matches!(format, Format::PowerPoint) {
        office_staging::convert_powerpoint(&safe_input, output, invoke)
    } else {
        invoke(&safe_input, output)
    }
}

pub(super) fn render_pdf(
    input: &Path,
    destination: &Path,
    max_pages: u32,
    stop: &StopToken,
) -> Result<u32, String> {
    let path = CString::new(input.as_os_str().as_bytes()).map_err(|_| "PDF 路径无效")?;
    // The provider and document are retained until the last borrowed page is drawn.
    let provider = unsafe {
        Owned::new(
            CGDataProviderCreateWithFilename(path.as_ptr()),
            CGDataProviderRelease,
        )
    }
    .ok_or("PDF 无法读取")?;
    let document = unsafe {
        Owned::new(
            CGPDFDocumentCreateWithProvider(provider.ptr),
            CGPDFDocumentRelease,
        )
    }
    .ok_or("PDF 无法打开")?;
    if !unsafe { CGPDFDocumentIsUnlocked(document.ptr) } {
        return Err("此 PDF 需要密码才能导出".into());
    }
    let count = unsafe { CGPDFDocumentGetNumberOfPages(document.ptr) }.min(max_pages as usize);
    let colors = unsafe { Owned::new(CGColorSpaceCreateDeviceRGB(), CGColorSpaceRelease) }
        .ok_or("无法创建页图色彩空间")?;
    for number in 1..=count {
        check_running(stop)?;
        let page = unsafe { CGPDFDocumentGetPage(document.ptr, number) };
        if page.is_null() {
            return Err(format!("第 {number} 页无法读取"));
        }
        let bitmap =
            render_page(page, &colors).map_err(|error| format!("第 {number} 页：{error}"))?;
        bitmap
            .save_with_format(destination.join(format!("{number}.png")), ImageFormat::Png)
            .map_err(|error| format!("第 {number} 页保存失败：{error}"))?;
    }
    Ok(count as u32)
}

fn render_page(page: Object, colors: &Owned) -> Result<RgbaImage, String> {
    let crop = unsafe { CGPDFPageGetBoxRect(page, CROP_BOX) };
    let rotation = unsafe { CGPDFPageGetRotationAngle(page) };
    let (width, height) = if rotation.rem_euclid(180) == 90 {
        (crop.height, crop.width)
    } else {
        (crop.width, crop.height)
    };
    let (width, height) = ((width * 2.0).ceil() as u32, (height * 2.0).ceil() as u32);
    crate::media::check_image_size(width, height)?;
    let row = width as usize * 4;
    let mut pixels = vec![255u8; row * height as usize];
    let rect = Rect {
        x: 0.0,
        y: 0.0,
        width: f64::from(width) / 2.0,
        height: f64::from(height) / 2.0,
    };
    // Premultiplied RGBA with a white backing, matching the old opaque page images.
    {
        let context = unsafe {
            Owned::new(
                CGBitmapContextCreate(
                    pixels.as_mut_ptr().cast(),
                    width as usize,
                    height as usize,
                    8,
                    row,
                    colors.ptr,
                    1,
                ),
                CGContextRelease,
            )
        }
        .ok_or("无法创建页图画布")?;
        unsafe {
            CGContextScaleCTM(context.ptr, 2.0, 2.0);
            let transform = CGPDFPageGetDrawingTransform(page, CROP_BOX, rect, 0, true);
            CGContextConcatCTM(context.ptr, transform);
            CGContextDrawPDFPage(context.ptr, page);
            CGContextFlush(context.ptr);
        }
    }
    RgbaImage::from_raw(width, height, pixels).ok_or_else(|| "页图尺寸不符".into())
}

type Object = *mut c_void;
type Release = unsafe extern "C" fn(Object);
const CROP_BOX: i32 = 1;

struct Owned {
    ptr: Object,
    release: Release,
}

impl Owned {
    fn new(ptr: Object, release: Release) -> Option<Self> {
        (!ptr.is_null()).then(|| Self { ptr, release })
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { (self.release)(self.ptr) };
    }
}

#[repr(C)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[repr(C)]
struct Transform {
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    tx: f64,
    ty: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGDataProviderCreateWithFilename(filename: *const c_char) -> Object;
    fn CGDataProviderRelease(provider: Object);
    fn CGPDFDocumentCreateWithProvider(provider: Object) -> Object;
    fn CGPDFDocumentRelease(document: Object);
    fn CGPDFDocumentIsUnlocked(document: Object) -> bool;
    fn CGPDFDocumentGetNumberOfPages(document: Object) -> usize;
    fn CGPDFDocumentGetPage(document: Object, page: usize) -> Object;
    fn CGPDFPageGetBoxRect(page: Object, box_type: i32) -> Rect;
    fn CGPDFPageGetRotationAngle(page: Object) -> i32;
    fn CGPDFPageGetDrawingTransform(
        page: Object,
        box_type: i32,
        rect: Rect,
        rotate: i32,
        preserve_aspect_ratio: bool,
    ) -> Transform;
    fn CGColorSpaceCreateDeviceRGB() -> Object;
    fn CGColorSpaceRelease(colors: Object);
    fn CGBitmapContextCreate(
        data: Object,
        width: usize,
        height: usize,
        bits: usize,
        row: usize,
        colors: Object,
        bitmap_info: u32,
    ) -> Object;
    fn CGContextConcatCTM(context: Object, transform: Transform);
    fn CGContextScaleCTM(context: Object, x: f64, y: f64);
    fn CGContextDrawPDFPage(context: Object, page: Object);
    fn CGContextFlush(context: Object);
    fn CGContextRelease(context: Object);
}
