use std::path::Path;

pub(in crate::backend::publishing) fn media_type(name: &str) -> Option<&'static str> {
    Some(
        match Path::new(name)
            .extension()?
            .to_str()?
            .to_ascii_lowercase()
            .as_str()
        {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "mp4" => "video/mp4",
            "mov" => "video/quicktime",
            "avi" => "video/x-msvideo",
            "mkv" => "video/x-matroska",
            _ => return None,
        },
    )
}

pub(in crate::backend::publishing) fn is_image_name(name: &str) -> bool {
    media_type(name).is_some_and(|kind| kind.starts_with("image/"))
}

pub(in crate::backend::publishing) fn strip_import_prefix(name: &str) -> &str {
    let base = Path::new(name)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(name);
    base.get(..13)
        .filter(|prefix| {
            prefix.ends_with('_') && prefix[..12].bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        .and_then(|_| base.get(13..))
        .filter(|rest| !rest.is_empty())
        .unwrap_or(base)
}

pub(in crate::backend::publishing) fn normalize_attachment_name(name: &str) -> String {
    strip_import_prefix(name)
        .trim()
        .replace('（', "(")
        .replace('）', ")")
}

pub(in crate::backend::publishing) fn numeric_image_key(name: &str) -> Option<(u64, i64)> {
    let normalized = normalize_attachment_name(name);
    numeric_image_key_normalized(&normalized)
}

fn numeric_image_key_normalized(name: &str) -> Option<(u64, i64)> {
    let stem = Path::new(name).file_stem()?.to_str()?.trim();
    if let Some(number) = stem
        .strip_prefix('(')
        .and_then(|stem| stem.strip_suffix(')'))
    {
        return Some((number.trim().parse().ok()?, -1));
    }
    let leading = stem
        .bytes()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    let main = stem[..leading].parse().ok()?;
    let tail = &stem[leading..];
    let sub = if tail.is_empty() {
        -1
    } else if let Some(number) = tail.strip_prefix(['.', '-', '_']) {
        number.parse().ok()?
    } else {
        tail.trim_start()
            .strip_prefix('(')?
            .strip_suffix(')')?
            .parse()
            .ok()?
    };
    Some((main, sub))
}

fn strip_cover_suffix(stem: &str) -> Option<(&str, bool)> {
    for suffix in ["cover", "封面"] {
        let Some(head) = stem.strip_suffix(suffix) else {
            continue;
        };
        if head.is_empty() {
            continue;
        }
        let trimmed = head.trim_end_matches(['-', '_', ' ']);
        let had_separator = trimmed.len() < head.len();
        if trimmed.is_empty() {
            continue;
        }
        return Some((trimmed, had_separator));
    }
    None
}

pub(in crate::backend::publishing) fn cover_rank(name: &str) -> Option<u8> {
    if !is_image_name(name) {
        return None;
    }
    let normalized = normalize_attachment_name(name);
    let stem = Path::new(&normalized)
        .file_stem()?
        .to_str()?
        .trim()
        .to_lowercase();
    if stem.is_empty() {
        return None;
    }
    // 0.jpg / 00.jpg
    if stem.bytes().all(|byte| byte == b'0') {
        return Some(0);
    }
    // 0-cover / 00-cover / 00_cover / 00-封面 / 00_封面 / 00 封面（仅限前导纯 0，排除日期或非 0 编号前缀）
    if let Some((prefix, _)) = strip_cover_suffix(&stem) {
        if prefix.bytes().all(|byte| byte == b'0') {
            return Some(1);
        }
    }
    // 精确裸封面
    if stem == "cover" {
        return Some(2);
    }
    if stem == "封面" {
        return Some(3);
    }
    // 显式命名封面变体（如 cover-main.jpg / 封面1.png / a4-cover.jpg），严禁以数字开头的非 0 前缀（如 20260422-cover.png / 1_cover.png）
    if stem.starts_with("cover-")
        || stem.starts_with("cover_")
        || stem.starts_with("封面")
    {
        return Some(4);
    }
    if let Some((prefix, had_separator)) = strip_cover_suffix(&stem) {
        if had_separator && !prefix.bytes().next().is_some_and(|byte| byte.is_ascii_digit()) {
            return Some(4);
        }
    }
    // 0 号子序号（如 0(1).jpg / 0.1.jpg / 0-1.jpg）
    if numeric_image_key_normalized(&normalized)
        .is_some_and(|(major, minor)| major == 0 && minor >= 0)
    {
        return Some(5);
    }
    None
}

fn uniform_image_key(name: &str) -> Option<(String, u64)> {
    let end = name.bytes().rposition(|byte| byte.is_ascii_digit())? + 1;
    let start = name.as_bytes()[..end]
        .iter()
        .rposition(|byte| !byte.is_ascii_digit())
        .map_or(0, |i| i + 1);
    Some((
        format!("{}\0{}", &name[..start], name[end..].to_lowercase()),
        name[start..end].parse().ok()?,
    ))
}

pub(in crate::backend::publishing) fn attachment_order(names: &[&str]) -> Vec<usize> {
    let normalized = names
        .iter()
        .map(|name| normalize_attachment_name(name))
        .collect::<Vec<_>>();
    let uniform: Option<Vec<_>> = (normalized.len() > 1)
        .then(|| {
            normalized
                .iter()
                .map(|name| uniform_image_key(name))
                .collect::<Option<Vec<_>>>()
        })
        .flatten()
        .filter(|keys| keys.windows(2).all(|pair| pair[0].0 == pair[1].0));
    let mut order = (0..normalized.len()).collect::<Vec<_>>();
    if let Some(values) = uniform {
        order.sort_by_key(|&index| values[index].1);
        return order;
    }
    order.sort_by_key(|&index| {
        let name = &normalized[index];
        let numeric = numeric_image_key_normalized(name);
        if let Some(rank) = cover_rank(name) {
            let (major, minor) = numeric.unwrap_or((u64::MAX, i64::MAX));
            (0u8, rank as u64, major, minor)
        } else if let Some((major, minor)) = numeric {
            (1u8, major, 0u64, minor)
        } else {
            (2u8, 0u64, 0u64, 0i64)
        }
    });
    order
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ordered<'a>(names: &[&'a str]) -> Vec<&'a str> {
        attachment_order(names)
            .into_iter()
            .map(|index| names[index])
            .collect()
    }

    #[test]
    fn cover_rank_handles_all_supported_variants_and_rejects_boundaries() {
        assert_eq!(cover_rank("0.jpg"), Some(0));
        assert_eq!(cover_rank("00.jpg"), Some(0));
        assert_eq!(cover_rank("3cebb7826e8a_00.jpg"), Some(0));

        for name in [
            "00-cover.jpg",
            "0-cover.png",
            "00_cover.jpg",
            "00 cover.webp",
            "00-封面.jpg",
            "00_封面.png",
            "3cebb7826e8a_00-cover.jpg",
            "ABCDEF012345_00-封面.jpg",
        ] {
            assert_eq!(cover_rank(name), Some(1), "expected rank 1 for {name}");
        }

        assert_eq!(cover_rank("cover.jpg"), Some(2));
        assert_eq!(cover_rank("aaaaaaaaaaaa_cover.jpg"), Some(2));
        assert_eq!(cover_rank("封面.jpg"), Some(3));
        assert_eq!(cover_rank("bbbbbbbbbbbb_封面.png"), Some(3));
        assert_eq!(cover_rank("cover-main.jpg"), Some(4));
        assert_eq!(cover_rank("封面1.png"), Some(4));
        assert_eq!(cover_rank("a4-cover.jpg"), Some(4));
        assert_eq!(cover_rank("0(1).jpg"), Some(5));
        assert_eq!(cover_rank("0.1.jpg"), Some(5));

        // 严格边界：日期前缀、非 0 编号前缀、数字正文、视频文件绝不能误判为封面
        for rejected in [
            "20260422-cover.png",
            "2026-04-22-cover.png",
            "20261217_封面.jpg",
            "1_cover.png",
            "01-cover.jpg",
            "2_cover.jpg",
            "10-封面.png",
            "01.jpg",
            "10.jpg",
            "01-正文.jpg",
            "00-cover.mp4",
            "cover.mov",
            "封面.mp4",
            "00.mp4",
        ] {
            assert_eq!(cover_rank(rejected), None, "should reject {rejected}");
        }
    }

    #[test]
    fn attachment_order_keeps_cover_first_with_and_without_hex_prefix() {
        let a4_names = [
            "3cebb7826e8a_00-cover.jpg",
            "3d52db6003fb_01.jpg",
            "a841298726c3_02.jpg",
            "e034226c5ae8_10.jpg",
            "f123456789ab_14.jpg",
        ];
        let shuffled = [
            a4_names[3],
            a4_names[1],
            a4_names[4],
            a4_names[0],
            a4_names[2],
        ];
        assert_eq!(ordered(&shuffled), a4_names);

        // 常见封面命名在飞书前缀 + 打乱顺序下均稳居首位
        for cover in [
            "aaaaaaaaaaaa_0.jpg",
            "aaaaaaaaaaaa_00.jpg",
            "aaaaaaaaaaaa_00-cover.jpg",
            "aaaaaaaaaaaa_0-cover.png",
            "aaaaaaaaaaaa_00_cover.jpg",
            "aaaaaaaaaaaa_00-封面.jpg",
            "aaaaaaaaaaaa_cover.jpg",
            "aaaaaaaaaaaa_封面.jpg",
            "aaaaaaaaaaaa_a4-cover.jpg",
            "aaaaaaaaaaaa_0(1).jpg",
        ] {
            let input = ["bbbbbbbbbbbb_02.jpg", "cccccccccccc_10.jpg", cover, "dddddddddddd_01.jpg"];
            assert_eq!(
                ordered(&input),
                vec![
                    cover,
                    "dddddddddddd_01.jpg",
                    "bbbbbbbbbbbb_02.jpg",
                    "cccccccccccc_10.jpg",
                ],
                "failed for {cover}"
            );
        }
    }

    #[test]
    fn attachment_order_preserves_boundary_files_and_uniform_templates() {
        // 日期前缀、非 0 编号前缀、视频文件不抢占数字正文首图
        assert_eq!(
            ordered(&["20260422-cover.png", "02.jpg", "01.jpg"]),
            vec!["01.jpg", "02.jpg", "20260422-cover.png"]
        );
        assert_eq!(
            ordered(&["1_cover.png", "02.jpg", "01.jpg"]),
            vec!["01.jpg", "02.jpg", "1_cover.png"]
        );
        assert_eq!(
            ordered(&["00-cover.mp4", "02.mp4", "01.mp4"]),
            vec!["01.mp4", "02.mp4", "00-cover.mp4"]
        );

        // 统一模板仍按尾数升序（含 cover-N / 1_cover..2_cover）
        assert_eq!(
            ordered(&["page-10.png", "page-2.png", "page-1.png"]),
            vec!["page-1.png", "page-2.png", "page-10.png"]
        );
        assert_eq!(
            ordered(&["cover-2.jpg", "cover-1.jpg"]),
            vec!["cover-1.jpg", "cover-2.jpg"]
        );
        assert_eq!(
            ordered(&["2_cover.png", "1_cover.png"]),
            vec!["1_cover.png", "2_cover.png"]
        );
    }
}
