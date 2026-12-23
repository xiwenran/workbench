use std::cmp::Ordering;

#[cfg(any(target_os = "macos", windows))]
mod platform {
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

    pub struct Collator(NonNull<c_void>);

    impl Collator {
        pub fn default_locale() -> Result<Self, String> {
            Self::open(std::ptr::null())
        }

        pub fn chinese_numeric() -> Result<Self, String> {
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

        pub fn compare(&self, a: &str, b: &str) -> Result<Ordering, String> {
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
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use std::cmp::Ordering;

    pub struct Collator {
        numeric: bool,
    }

    impl Collator {
        pub fn default_locale() -> Result<Self, String> {
            Ok(Self { numeric: false })
        }

        pub fn chinese_numeric() -> Result<Self, String> {
            Ok(Self { numeric: true })
        }

        pub fn compare(&self, a: &str, b: &str) -> Result<Ordering, String> {
            if self.numeric {
                Ok(super::natural_compare(a, b))
            } else {
                Ok(a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)))
            }
        }
    }
}

#[cfg(feature = "desktop")]
pub(super) use platform::Collator;

#[allow(dead_code)]
fn natural_compare(a: &str, b: &str) -> Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek(), bi.peek()) {
            (None, None) => return a.cmp(b),
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ac), Some(&bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                while let Some(&c) = ai.peek() {
                    if c.is_ascii_digit() {
                        an.push(c);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut bn = String::new();
                while let Some(&c) = bi.peek() {
                    if c.is_ascii_digit() {
                        bn.push(c);
                        bi.next();
                    } else {
                        break;
                    }
                }
                let a_trim = an.trim_start_matches('0');
                let b_trim = bn.trim_start_matches('0');
                let ord = a_trim
                    .len()
                    .cmp(&b_trim.len())
                    .then_with(|| a_trim.cmp(b_trim))
                    .then_with(|| an.len().cmp(&bn.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), Some(_)) => {
                let ac = ai.next().unwrap();
                let bc = bi.next().unwrap();
                let ord = ac.to_lowercase().cmp(bc.to_lowercase());
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::natural_compare;

    #[test]
    fn natural_compare_orders_numeric_segments_and_prefixes() {
        let mut names = vec!["10.png", "2.png", "1.png", "图12.png", "图2.png", "01.png"];
        names.sort_by(|a, b| natural_compare(a, b));
        assert_eq!(names, vec!["1.png", "01.png", "2.png", "10.png", "图2.png", "图12.png"]);
    }
}
