use image::{Rgb, RgbImage};
use objc2::{
    class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::{AnyObject, Bool},
    sel,
};
use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{kCGColorSpaceSRGB, CGColorSpace};
use objc2_foundation::NSData;
use std::ffi::c_void;

#[link(name = "CoreImage", kind = "framework")]
extern "C" {
    static kCIFormatRGBA8: i32;
}

pub(super) struct Curl {
    context: Retained<AnyObject>,
    color: CFRetained<CGColorSpace>,
}

pub(super) struct Pair {
    filter: Retained<AnyObject>,
    bounds: CGRect,
    bitmap: Vec<u8>,
    mirror: bool,
}

impl Curl {
    pub(super) fn new() -> Option<Self> {
        autoreleasepool(|_| {
            // The SDK exposes this Objective-C factory as pageCurlWithShadowTransitionFilter.
            let supported: Bool = unsafe {
                msg_send![class!(CIFilter), respondsToSelector: sel!(pageCurlWithShadowTransitionFilter)]
            };
            if !supported.as_bool() {
                return None;
            }
            let context: Option<Retained<AnyObject>> =
                unsafe { msg_send![class!(CIContext), context] };
            Some(Self {
                context: context?,
                color: CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }))?,
            })
        })
    }

    pub(super) fn pair(&self, from: &RgbImage, to: &RgbImage, mirror: bool) -> Option<Pair> {
        let (width, height) = from.dimensions();
        if width == 0 || height == 0 || to.dimensions() != (width, height) {
            return None;
        }
        let bounds = CGRect::new(
            CGPoint::new(0.0, 0.0),
            CGSize::new(width.into(), height.into()),
        );
        autoreleasepool(|_| {
            let from = self.image(from, mirror)?;
            let to = self.image(to, mirror)?;
            let filter: Option<Retained<AnyObject>> =
                unsafe { msg_send![class!(CIFilter), pageCurlWithShadowTransitionFilter] };
            let filter = filter?;
            unsafe {
                let _: () = msg_send![&*filter, setInputImage: &*from];
                let _: () = msg_send![&*filter, setTargetImage: &*to];
                let _: () = msg_send![&*filter, setBacksideImage: &*from];
                let _: () = msg_send![&*filter, setExtent: bounds];
                let _: () = msg_send![&*filter, setShadowExtent: bounds];
            }
            let bytes = rgba_size(width, height)?;
            let mut bitmap = Vec::new();
            bitmap.try_reserve_exact(bytes).ok()?;
            bitmap.resize(bytes, 0);
            Some(Pair {
                filter,
                bounds,
                bitmap,
                mirror,
            })
        })
    }

    fn image(&self, source: &RgbImage, mirror: bool) -> Option<Retained<AnyObject>> {
        let (width, height) = source.dimensions();
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(rgba_size(width, height)?).ok()?;
        for y in 0..height {
            for col in 0..width {
                let x = if mirror { width - 1 - col } else { col };
                let [r, g, b] = source[(x, y)].0;
                bytes.extend_from_slice(&[r, g, b, 255]);
            }
        }
        let data = NSData::with_bytes(&bytes);
        let size = CGSize::new(width.into(), height.into());
        let stride = width as usize * 4;
        // NSData owns the pixel copy; CIImage retains the NSData it references.
        unsafe {
            msg_send![class!(CIImage), imageWithBitmapData: &*data, bytesPerRow: stride,
                size: size, format: kCIFormatRGBA8, colorSpace: &*self.color]
        }
    }

    fn bitmap(&self, image: &AnyObject, bounds: CGRect, storage: &mut [u8], stride: isize) {
        // The caller owns a width*height*4-byte RGBA allocation for these bounds.
        unsafe {
            let _: () = msg_send![&*self.context, render: image,
                toBitmap: storage.as_mut_ptr().cast::<c_void>(), rowBytes: stride,
                bounds: bounds, format: kCIFormatRGBA8, colorSpace: &*self.color];
        }
    }
}

impl Pair {
    pub(super) fn render(
        &mut self,
        curl: &Curl,
        target: &RgbImage,
        output: &mut RgbImage,
        progress: f64,
    ) -> bool {
        let (width, height) = output.dimensions();
        if target.dimensions() != (width, height)
            || (f64::from(width), f64::from(height))
                != (self.bounds.size.width, self.bounds.size.height)
        {
            return false;
        }
        self.bitmap.fill(0);
        autoreleasepool(|_| {
            let rolled: Option<Retained<AnyObject>> = unsafe {
                let _: () = msg_send![&*self.filter, setTime: progress as f32];
                msg_send![&*self.filter, outputImage]
            };
            let Some(rolled) = rolled else {
                return false;
            };
            curl.bitmap(&rolled, self.bounds, &mut self.bitmap, width as isize * 4);
            if !self.bitmap.chunks_exact(4).any(|pixel| pixel[3] != 0) {
                return false;
            }
            composite(&self.bitmap, target, output, self.mirror);
            true
        })
    }
}

fn composite(bitmap: &[u8], target: &RgbImage, output: &mut RgbImage, mirror: bool) {
    let width = output.width();
    for (x, y, pixel) in output.enumerate_pixels_mut() {
        let col = if mirror { width - 1 - x } else { x };
        let offset = (y as usize * width as usize + col as usize) * 4;
        let source = &bitmap[offset..offset + 4];
        let behind = 255 - u16::from(source[3]);
        // Core Image outputs premultiplied RGB; fill any transparent area from the next page.
        *pixel = Rgb(std::array::from_fn(|channel| {
            let base = (u16::from(target[(x, y)][channel]) * behind + 127) / 255;
            (u16::from(source[channel]) + base).min(255) as u8
        }));
    }
}

fn rgba_size(width: u32, height: u32) -> Option<usize> {
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)
}

#[cfg(test)]
#[test]
fn rongjing_page_video_core_image_mirrors_bitmap_without_mirroring_target() {
    let target = RgbImage::from_fn(2, 1, |x, _| {
        if x == 0 {
            Rgb([20, 40, 60])
        } else {
            Rgb([40, 60, 80])
        }
    });
    let mut result = RgbImage::new(2, 1);
    composite(&[100, 0, 0, 128, 0, 0, 0, 0], &target, &mut result, true);
    assert_eq!(result[(0, 0)], target[(0, 0)]);
    assert_eq!(result[(1, 0)], Rgb([120, 30, 40]));
}

#[cfg(test)]
#[test]
#[ignore = "requires a macOS session that can create a Core Image context"]
fn rongjing_page_video_core_image_renders_one_curl_frame() {
    let curl = Curl::new().expect("the macOS Core Image curl filter must be available");
    let first = RgbImage::from_fn(320, 192, |_, y| {
        if y < 96 {
            Rgb([231, 65, 34])
        } else {
            Rgb([130, 40, 78])
        }
    });
    let next = RgbImage::from_pixel(320, 192, Rgb([39, 134, 212]));
    let mut pair = curl.pair(&first, &next, false).unwrap();
    let mut bitmap = vec![0; 320 * 192 * 4];
    let identity = curl.image(&first, false).unwrap();
    curl.bitmap(&identity, pair.bounds, &mut bitmap, 320 * 4);
    assert!(first
        .get_pixel(0, 0)
        .0
        .into_iter()
        .zip(&bitmap[..3])
        .all(|(a, b)| a.abs_diff(*b) <= 2));
    let mut output = RgbImage::new(320, 192);
    assert!(pair.render(&curl, &next, &mut output, 0.5));
    assert_ne!(output, next);
    assert_ne!(output, first);
}
