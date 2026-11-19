use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use image::{GrayImage, ImageFormat, ImageReader, Limits};
use std::{
    error::Error,
    fs::File,
    io::BufReader,
    os::fd::{FromRawFd, RawFd},
};

pub(in crate::mobile_control) struct Evidence {
    dir: Dir,
    instance: String,
}

impl Evidence {
    pub(in crate::mobile_control) fn directory(&self) -> std::io::Result<Dir> {
        self.dir.try_clone()
    }
    pub(in crate::mobile_control) fn from_descriptor(
        fd: RawFd,
        instance: String,
    ) -> Result<Self, Box<dyn Error>> {
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if !session(&instance)
            || flags < 0
            || flags & libc::O_ACCMODE != libc::O_RDONLY
            || unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0
            || unsafe { stat.assume_init() }.st_mode & libc::S_IFMT != libc::S_IFDIR
        {
            return Err("手机截图证据目录无效".into());
        }
        // The helper takes ownership of the parent-provided directory descriptor.
        let dir = Dir::from_std_file(unsafe { File::from_raw_fd(fd) });
        Ok(Self { dir, instance })
    }

    pub(super) fn prove(
        &self,
        before: &str,
        after: &str,
        resumed: bool,
    ) -> Result<(), Box<dyn Error>> {
        let previous = self.frame(before, !resumed)?;
        let current = self.frame(after, true)?;
        let expected = if resumed { 0..=3 } else { 820..=950 };
        if !matching_shift(&previous, &current, expected) {
            return Err("无法从截图确认第二屏位置，保留原相册断点".into());
        }
        Ok(())
    }

    pub(in crate::mobile_control) fn current_file(
        &self,
        name: &str,
    ) -> Result<File, Box<dyn Error>> {
        self.open(name, true)
    }

    fn open(&self, name: &str, current: bool) -> Result<File, Box<dyn Error>> {
        let (instance, sequence) = name
            .strip_suffix(".png")
            .and_then(|stem| stem.split_once('-'))
            .ok_or("手机截图名称无效")?;
        if !session(instance)
            || (current && instance != self.instance)
            || !(4..=8).contains(&sequence.len())
            || !sequence.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err("手机截图不属于本次设备会话".into());
        }
        let file = self
            .dir
            .open_with(
                name,
                OpenOptions::new()
                    .read(true)
                    .follow(FollowSymlinks::No)
                    .custom_flags(libc::O_NONBLOCK),
            )?
            .into_std();
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > 24 * 1024 * 1024 {
            return Err("手机截图文件无效".into());
        }
        Ok(file)
    }

    fn frame(&self, name: &str, current: bool) -> Result<GrayImage, Box<dyn Error>> {
        Ok(decode_frame(self.open(name, current)?)?.into_luma8())
    }
}

pub(in crate::mobile_control) fn decode_frame(
    file: File,
) -> Result<image::DynamicImage, Box<dyn Error>> {
    let mut reader = ImageReader::with_format(BufReader::new(file), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(1200);
    limits.max_image_height = Some(2670);
    limits.max_alloc = Some(32 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode()?;
    if (image.width(), image.height()) != (1200, 2670) {
        return Err("手机截图尺寸不符".into());
    }
    Ok(image)
}

fn session(value: &str) -> bool {
    value.len() == 8
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

// Compare the photo interiors, away from selection badges and screen chrome.
// The legacy row coordinates imply an upward movement of roughly 887 pixels.
fn matching_shift(
    before: &GrayImage,
    after: &GrayImage,
    expected: std::ops::RangeInclusive<u32>,
) -> bool {
    const X: [u32; 12] = [55, 115, 175, 235, 455, 515, 575, 635, 855, 915, 975, 1035];
    let points: Vec<_> = (820..1450)
        .step_by(13)
        .flat_map(|y| X.map(|x| (x, y, after.get_pixel(x, y).0[0])))
        .collect();
    let count = points.len() as u32;
    let mut scores: Vec<_> = (0..=1080)
        .map(|shift| {
            let error = points
                .iter()
                .map(|(x, y, luma)| u32::from(luma.abs_diff(before.get_pixel(*x, *y + shift).0[0])))
                .sum::<u32>();
            (error, shift)
        })
        .collect();
    scores.sort_unstable();
    let (best, shift) = scores[0];
    expected.contains(&shift)
        && best <= count * 8
        && scores
            .iter()
            .find(|(_, other)| other.abs_diff(shift) > 10)
            .is_some_and(|(score, _)| *score >= best + count * 3)
}

#[cfg(test)]
#[test]
fn mobile_selection_requires_the_expected_viewport_movement() {
    use image::Luma;
    let source = GrayImage::from_fn(1200, 2670, |x, y| {
        Luma([((x.wrapping_mul(43) ^ y.wrapping_mul(137)).wrapping_mul(47) % 251) as u8])
    });
    let shifted = |offset: u32| {
        GrayImage::from_fn(1200, 2670, |x, y| {
            *source.get_pixel(x, (y + offset).min(2669))
        })
    };
    assert!(matching_shift(&source, &shifted(887), 820..=950));
    assert!(!matching_shift(&source, &source, 820..=950));
    assert!(!matching_shift(&source, &shifted(400), 820..=950));
    assert!(matching_shift(&source, &source, 0..=3));
}
