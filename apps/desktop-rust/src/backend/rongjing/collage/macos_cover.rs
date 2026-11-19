use image::RgbaImage;
use std::{ffi::c_void, ptr};

const WIDTH: u32 = 1920;
const HEIGHT: u32 = 600;
const UTF8: u32 = 0x0800_0100;
const PREMULTIPLIED_LAST: u32 = 1;
const FONT: &str = "STSongti-SC-Black";
type Object = *mut c_void;

#[repr(C)]
struct Range {
    location: isize,
    length: isize,
}

#[repr(C)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

struct Owned(Object, unsafe extern "C" fn(Object));

impl Owned {
    fn new(
        value: Object,
        release: unsafe extern "C" fn(Object),
        error: &str,
    ) -> Result<Self, String> {
        if value.is_null() {
            return Err(error.into());
        }
        Ok(Self(value, release))
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { (self.1)(self.0) };
    }
}

struct Line {
    line: Owned,
    width: f64,
    centre_to_baseline: f64,
}

impl Line {
    fn new(text: &str, size: f64) -> Result<Self, String> {
        let text_length = text.encode_utf16().count() as isize;
        let text = string(text)?;
        let font_name = string(FONT)?;
        let font = Owned::new(
            unsafe { CTFontCreateWithName(font_name.0, size, ptr::null()) },
            CFRelease,
            "系统宋体不可用",
        )?;
        let attributed = Owned::new(
            unsafe { CFAttributedStringCreateMutable(ptr::null(), 0) },
            CFRelease,
            "封面文字无法建立",
        )?;
        unsafe {
            CFAttributedStringReplaceString(
                attributed.0,
                Range {
                    location: 0,
                    length: 0,
                },
                text.0,
            );
            CFAttributedStringSetAttribute(
                attributed.0,
                Range {
                    location: 0,
                    length: text_length,
                },
                kCTFontAttributeName,
                font.0,
            );
            CFAttributedStringSetAttribute(
                attributed.0,
                Range {
                    location: 0,
                    length: text_length,
                },
                kCTForegroundColorFromContextAttributeName,
                kCFBooleanTrue,
            );
        }
        let line = Owned::new(
            unsafe { CTLineCreateWithAttributedString(attributed.0) },
            CFRelease,
            "封面文字无法排版",
        )?;
        let mut ascent = 0.0;
        let mut descent = 0.0;
        let width = unsafe {
            CTLineGetTypographicBounds(line.0, &mut ascent, &mut descent, ptr::null_mut())
        };
        if !width.is_finite() || width <= 0.0 || !ascent.is_finite() || !descent.is_finite() {
            return Err("封面文字尺寸不可读取".into());
        }
        Ok(Self {
            line,
            width,
            centre_to_baseline: (ascent - descent) * 0.5,
        })
    }
}

fn string(value: &str) -> Result<Owned, String> {
    Owned::new(
        unsafe {
            CFStringCreateWithBytes(ptr::null(), value.as_ptr(), value.len() as isize, UTF8, 0)
        },
        CFRelease,
        "封面文字无法读取",
    )
}

pub(super) fn title_layer(title: &str, subtitle: &str) -> Result<RgbaImage, String> {
    let row = WIDTH as usize * 4;
    let mut pixels = vec![0; row * HEIGHT as usize];
    let colour = Owned::new(
        unsafe { CGColorSpaceCreateDeviceRGB() },
        CGColorSpaceRelease,
        "封面文字色彩空间不可用",
    )?;
    {
        let canvas = Owned::new(
            unsafe {
                CGBitmapContextCreate(
                    pixels.as_mut_ptr().cast(),
                    WIDTH as usize,
                    HEIGHT as usize,
                    8,
                    row,
                    colour.0,
                    PREMULTIPLIED_LAST,
                )
            },
            CGContextRelease,
            "封面文字画布无法创建",
        )?;
        // Core Graphics has an upward y-axis, so the old canvas rotation changes sign.
        unsafe {
            CGContextTranslateCTM(canvas.0, f64::from(WIDTH) / 2.0, f64::from(HEIGHT) / 2.0);
            CGContextRotateCTM(canvas.0, 8.0_f64.to_radians());
        }
        for (text, initial, centre) in [(title, 108.0, 92.0), (subtitle, 92.0, -64.0)] {
            let mut size = initial;
            let mut line = Line::new(text, size)?;
            let limit = f64::from(WIDTH) * 0.88;
            if line.width + 65.0 > limit {
                size *= limit / (line.width + 65.0);
                line = Line::new(text, size)?;
            }
            let strip = line.width + 65.0;
            unsafe {
                CGContextSetRGBFillColor(canvas.0, 1.0, 1.0, 0.0, 1.0);
                CGContextFillRect(
                    canvas.0,
                    Rect {
                        x: -strip / 2.0,
                        y: centre - size * 0.58,
                        width: strip,
                        height: size * 1.16,
                    },
                );
                CGContextSetRGBFillColor(canvas.0, 8.0 / 255.0, 8.0 / 255.0, 8.0 / 255.0, 1.0);
                CGContextSetTextPosition(
                    canvas.0,
                    -line.width / 2.0,
                    centre - line.centre_to_baseline,
                );
                CTLineDraw(line.line.0, canvas.0);
            }
        }
        unsafe { CGContextFlush(canvas.0) };
    }
    // The shared collage compositor expects straight, rather than premultiplied, alpha.
    for pixel in pixels.chunks_exact_mut(4) {
        let alpha = u16::from(pixel[3]);
        if (1..255).contains(&alpha) {
            for component in &mut pixel[..3] {
                *component = ((u16::from(*component) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
    }
    RgbaImage::from_raw(WIDTH, HEIGHT, pixels).ok_or_else(|| "封面文字画布尺寸无效".into())
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: Object;
    fn CFStringCreateWithBytes(
        allocator: *const c_void,
        bytes: *const u8,
        length: isize,
        encoding: u32,
        external: u8,
    ) -> Object;
    fn CFAttributedStringCreateMutable(allocator: *const c_void, length: isize) -> Object;
    fn CFAttributedStringReplaceString(value: Object, range: Range, replacement: Object);
    fn CFAttributedStringSetAttribute(value: Object, range: Range, key: Object, attribute: Object);
    fn CFRelease(value: Object);
}

#[link(name = "CoreText", kind = "framework")]
unsafe extern "C" {
    static kCTFontAttributeName: Object;
    static kCTForegroundColorFromContextAttributeName: Object;
    fn CTFontCreateWithName(name: Object, size: f64, transform: *const c_void) -> Object;
    fn CTLineCreateWithAttributedString(value: Object) -> Object;
    fn CTLineGetTypographicBounds(
        line: Object,
        ascent: *mut f64,
        descent: *mut f64,
        leading: *mut f64,
    ) -> f64;
    fn CTLineDraw(line: Object, context: Object);
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGColorSpaceCreateDeviceRGB() -> Object;
    fn CGColorSpaceRelease(space: Object);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits: usize,
        row: usize,
        space: Object,
        info: u32,
    ) -> Object;
    fn CGContextRelease(context: Object);
    fn CGContextTranslateCTM(context: Object, x: f64, y: f64);
    fn CGContextRotateCTM(context: Object, radians: f64);
    fn CGContextSetRGBFillColor(context: Object, red: f64, green: f64, blue: f64, alpha: f64);
    fn CGContextFillRect(context: Object, rect: Rect);
    fn CGContextSetTextPosition(context: Object, x: f64, y: f64);
    fn CGContextFlush(context: Object);
}
