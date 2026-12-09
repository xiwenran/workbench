use super::{order_points, Quad};
use image::RgbImage;
use objc2::{
    class, msg_send,
    rc::{autoreleasepool, Allocated, Retained},
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_core_foundation::{CGPoint, CGSize};
use objc2_core_graphics::{kCGColorSpaceSRGB, CGColorSpace};
use objc2_foundation::NSData;
use std::ptr;

#[link(name = "CoreImage", kind = "framework")]
extern "C" {
    static kCIFormatRGBA8: i32;
}

#[link(name = "Vision", kind = "framework")]
extern "C" {}

const MIN_CONFIDENCE: f32 = 0.5;
const MIN_AREA_RATIO: f64 = 0.12;
const MAX_AREA_RATIO: f64 = 0.985;

pub(super) fn detect_document_corners(input: &RgbImage) -> Option<Quad> {
    let (width, height) = input.dimensions();
    if width.min(height) < 32 {
        return None;
    }
    let byte_len = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;

    autoreleasepool(|_| {
        let req_cls = AnyClass::get(c"VNDetectDocumentSegmentationRequest")?;
        let handler_cls = AnyClass::get(c"VNImageRequestHandler")?;
        let color = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }))?;

        let mut bytes = Vec::new();
        bytes.try_reserve_exact(byte_len).ok()?;
        for y in 0..height {
            for x in 0..width {
                let [r, g, b] = input[(x, y)].0;
                bytes.extend_from_slice(&[r, g, b, 255]);
            }
        }
        let data = NSData::with_bytes(&bytes);
        let size = CGSize::new(width.into(), height.into());
        let stride = width as usize * 4;

        let ci_image: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                class!(CIImage),
                imageWithBitmapData: &*data,
                bytesPerRow: stride,
                size: size,
                format: kCIFormatRGBA8,
                colorSpace: &*color
            ]
        };
        let ci_image = ci_image?;

        let options: Option<Retained<AnyObject>> =
            unsafe { msg_send![class!(NSDictionary), dictionary] };
        let options = options?;

        let handler: Option<Retained<AnyObject>> = unsafe {
            let alloc: Allocated<AnyObject> = msg_send![handler_cls, alloc];
            msg_send![alloc, initWithCIImage: &*ci_image, options: &*options]
        };
        let handler = handler?;

        let request: Option<Retained<AnyObject>> = unsafe { msg_send![req_cls, new] };
        let request = request?;

        let requests: Option<Retained<AnyObject>> =
            unsafe { msg_send![class!(NSArray), arrayWithObject: &*request] };
        let requests = requests?;

        let mut error: *mut AnyObject = ptr::null_mut();
        let ok: Bool =
            unsafe { msg_send![&*handler, performRequests: &*requests, error: &mut error] };
        if !ok.as_bool() {
            return None;
        }

        let results: Option<Retained<AnyObject>> = unsafe { msg_send![&*request, results] };
        let results = results?;
        let obs: Option<Retained<AnyObject>> = unsafe { msg_send![&*results, firstObject] };
        let obs = obs?;

        let confidence: f32 = unsafe { msg_send![&*obs, confidence] };
        if !confidence.is_finite() || confidence < MIN_CONFIDENCE {
            return None;
        }

        let tl: CGPoint = unsafe { msg_send![&*obs, topLeft] };
        let tr: CGPoint = unsafe { msg_send![&*obs, topRight] };
        let br: CGPoint = unsafe { msg_send![&*obs, bottomRight] };
        let bl: CGPoint = unsafe { msg_send![&*obs, bottomLeft] };

        let w = f64::from(width);
        let h = f64::from(height);
        let to_pixel = |p: CGPoint| -> Option<[f64; 2]> {
            if !p.x.is_finite() || !p.y.is_finite() {
                return None;
            }
            Some([
                (p.x * w).clamp(0.0, f64::from(width - 1)),
                ((1.0 - p.y) * h).clamp(0.0, f64::from(height - 1)),
            ])
        };

        let raw = [to_pixel(tl)?, to_pixel(tr)?, to_pixel(br)?, to_pixel(bl)?];
        let quad = order_points(raw).ok()?;
        let area_ratio = quad_area_ratio(quad, w, h);
        if !(MIN_AREA_RATIO..=MAX_AREA_RATIO).contains(&area_ratio) {
            return None;
        }
        Some(quad)
    })
}

fn quad_area_ratio(quad: Quad, width: f64, height: f64) -> f64 {
    let double_area = (0..4)
        .map(|i| {
            let [x1, y1] = quad[i];
            let [x2, y2] = quad[(i + 1) % 4];
            x1 * y2 - y1 * x2
        })
        .sum::<f64>()
        .abs();
    double_area / (2.0 * width * height)
}
