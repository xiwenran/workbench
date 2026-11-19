use std::{
    cmp::Ordering,
    ffi::{c_char, c_void},
    ptr::NonNull,
};

#[cfg_attr(target_os = "macos", link(name = "icucore"))]
#[cfg_attr(windows, link(name = "icu"))]
unsafe extern "C" {
    fn ucol_open(locale: *const c_char, error: *mut i32) -> *mut c_void;
    fn ucol_strcollUTF8(
        collator: *const c_void,
        left: *const c_char,
        left_len: i32,
        right: *const c_char,
        right_len: i32,
        error: *mut i32,
    ) -> i32;
    fn ucol_close(collator: *mut c_void);
}

pub(super) struct Collator(NonNull<c_void>);

impl Collator {
    pub(super) fn default_locale() -> Result<Self, String> {
        Self::open(std::ptr::null())
    }

    pub(super) fn chinese_numeric() -> Result<Self, String> {
        Self::open(c"zh-CN-u-kn-true".as_ptr())
    }

    fn open(locale: *const c_char) -> Result<Self, String> {
        let mut status = 0;
        let raw = unsafe { ucol_open(locale, &mut status) };
        let handle = NonNull::new(raw).map(Self).ok_or("系统素材排序不可用")?;
        if status > 0 {
            return Err("系统素材排序不可用".into());
        }
        Ok(handle)
    }

    pub(super) fn compare(&self, a: &str, b: &str) -> Result<Ordering, String> {
        let mut status = 0;
        let a_len = i32::try_from(a.len()).map_err(|_| "素材名称过长")?;
        let b_len = i32::try_from(b.len()).map_err(|_| "素材名称过长")?;
        let ordering = unsafe {
            ucol_strcollUTF8(
                self.0.as_ptr(),
                a.as_ptr().cast(),
                a_len,
                b.as_ptr().cast(),
                b_len,
                &mut status,
            )
        };
        if status > 0 {
            return Err("系统素材名称排序失败".into());
        }
        Ok(ordering.cmp(&0))
    }
}

impl Drop for Collator {
    fn drop(&mut self) {
        unsafe { ucol_close(self.0.as_ptr()) };
    }
}
