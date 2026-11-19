use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
use icu_normalizer::ComposingNormalizer;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{Cursor, Read},
    path::Path,
};
use zip::{CompressionMethod, ZipArchive};

pub(super) const MAX_TEXT: usize = 16 * 1024 * 1024;
const MAX_EXPANDED: u64 = 128 * 1024 * 1024;
const MAX_MEMBERS: usize = 1000;
const ARCHIVE: &str = "ZIP 目录或成员格式有误";
const PATH: &str = "ZIP 包含不安全、重复或特殊文件";
const SIZE: &str = "文件解压大小超过上限或与清单不符";
const ENCODING: &str = "聊天文字编码无法识别";
const EMPTY: &str = "聊天文字为空";

pub(super) struct Prepared {
    pub(super) text: String,
    member: String,
    encoding: &'static str,
    original: String,
    skipped: usize,
}

impl Prepared {
    pub(super) fn manifest(&self, source: &str, digest: &str) -> Value {
        json!({"schema_version":1,"source_name":source,"source_sha256":digest,
            "sources":[{"file":"source-001.txt","original_member":self.member,
            "original_encoding":self.encoding,"original_text_sha256":self.original,
            "utf8_sha256":sha(self.text.as_bytes()),"lines":line_count(&self.text)}],
            "skipped_attachments":self.skipped,"identity":"unconfirmed","message_count":null,
            "warnings":["需结合原文确认本人身份"]})
    }
}

pub(super) fn prepare(source: &str, payload: &[u8]) -> Result<Prepared, &'static str> {
    let (member, data, skipped) = match source {
        "input-001.txt" => (source.into(), payload.to_vec(), 0),
        "input-001.zip" => text_from_zip(payload)?,
        _ => return Err(ENCODING),
    };
    if data.len() > MAX_TEXT {
        return Err(SIZE);
    }
    let (text, encoding) = if let Some(bytes) = data.strip_prefix(&[0xff, 0xfe]) {
        (
            UTF_16LE
                .decode_without_bom_handling_and_without_replacement(bytes)
                .ok_or(ENCODING)?,
            "utf-16",
        )
    } else if let Some(bytes) = data.strip_prefix(&[0xfe, 0xff]) {
        (
            UTF_16BE
                .decode_without_bom_handling_and_without_replacement(bytes)
                .ok_or(ENCODING)?,
            "utf-16",
        )
    } else if let Ok(text) =
        std::str::from_utf8(data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&data))
    {
        (text.into(), "utf-8-sig")
    } else {
        (
            GB18030
                .decode_without_bom_handling_and_without_replacement(&data)
                .ok_or(ENCODING)?,
            "gb18030",
        )
    };
    if text.trim().is_empty() {
        return Err(EMPTY);
    }
    if text.len() > MAX_TEXT || text.chars().any(|ch| matches!(ch, '\u{0000}'..='\u{0008}' | '\u{000b}' | '\u{000c}' | '\u{000e}'..='\u{001f}')) {
        return Err(ENCODING);
    }
    Ok(Prepared {
        text: text.into_owned(),
        member,
        encoding,
        original: sha(&data),
        skipped,
    })
}

pub(super) fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn line_count(text: &str) -> usize {
    let endings = text.replace("\r\n", "\n");
    endings
        .split_terminator(['\n', '\r', '\u{0085}', '\u{2028}', '\u{2029}'])
        .count()
}

fn text_from_zip(payload: &[u8]) -> Result<(String, Vec<u8>, usize), &'static str> {
    let (count, start, end) = directory(payload)?;
    let mut archive = ZipArchive::new(Cursor::new(payload)).map_err(|_| ARCHIVE)?;
    if archive.len() != count {
        return Err(PATH);
    }
    let mut names = HashSet::new();
    let mut offsets = HashSet::new();
    let mut expanded = 0u64;
    let mut skipped = 0;
    let mut wanted = None;
    for index in 0..count {
        let file = archive.by_index_raw(index).map_err(|_| ARCHIVE)?;
        let name = file.name();
        let parts: Vec<_> = name.split('/').collect();
        if name.is_empty()
            || name.starts_with('/')
            || name.contains(['\\', ':'])
            || name.chars().any(|ch| ch <= '\u{001f}')
            || parts.contains(&"..")
            || file
                .unix_mode()
                .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000 | 0o040000))
        {
            return Err(PATH);
        }
        let normalized = parts
            .into_iter()
            .filter(|part| !part.is_empty() && *part != ".")
            .collect::<Vec<_>>()
            .join("/");
        let normalized = ComposingNormalizer::new_nfc()
            .normalize(&normalized)
            .to_lowercase();
        if normalized.is_empty() || !names.insert(normalized) {
            return Err(PATH);
        }
        if file.encrypted()
            || !matches!(
                file.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
            || !offsets.insert(file.header_start())
        {
            return Err(ARCHIVE);
        }
        same_headers(payload, &file, start, end)?;
        expanded = expanded.checked_add(file.size()).ok_or(SIZE)?;
        if expanded > MAX_EXPANDED {
            return Err(SIZE);
        }
        if file.is_dir() {
            continue;
        }
        if !Path::new(name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
        {
            skipped += 1;
            continue;
        }
        if file.size() > MAX_TEXT as u64 {
            return Err(SIZE);
        }
        if wanted
            .replace((index, name.to_owned(), file.size()))
            .is_some()
        {
            return Err("压缩包包含多份聊天文字，请分开分享");
        }
    }
    let (index, name, size) = wanted.ok_or("ZIP 中没有可分析的 TXT")?;
    let file = archive.by_index(index).map_err(|_| ARCHIVE)?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ARCHIVE)?;
    if bytes.len() as u64 != size {
        return Err(SIZE);
    }
    Ok((name, bytes, skipped))
}

fn directory(data: &[u8]) -> Result<(usize, usize, usize), &'static str> {
    let last = data.len().checked_sub(22).ok_or(ARCHIVE)?;
    let eocd = (data.len().saturating_sub(65557)..=last)
        .rev()
        .find(|&offset| {
            data.get(offset..offset + 4) == Some(&[0x50, 0x4b, 0x05, 0x06])
                && u16_at(data, offset + 20).is_ok_and(|count| offset + 22 + count == data.len())
        })
        .ok_or(ARCHIVE)?;
    let count = u16_at(data, eocd + 10)?;
    if eocd >= 20 && data[eocd - 20..eocd - 16] == [0x50, 0x4b, 0x06, 0x07] {
        return Err(ARCHIVE);
    }
    let start = u32_at(data, eocd + 16)?;
    let size = u32_at(data, eocd + 12)?;
    if count > MAX_MEMBERS
        || u16_at(data, eocd + 4)? != 0
        || u16_at(data, eocd + 6)? != 0
        || count != u16_at(data, eocd + 8)?
        || start.checked_add(size) != Some(eocd)
    {
        return Err(ARCHIVE);
    }
    Ok((count, start, eocd))
}

fn same_headers(
    data: &[u8],
    file: &zip::read::ZipFile<'_>,
    start: usize,
    end: usize,
) -> Result<(), &'static str> {
    let central = usize::try_from(file.central_header_start()).map_err(|_| ARCHIVE)?;
    let local = usize::try_from(file.header_start()).map_err(|_| ARCHIVE)?;
    if central < start
        || central.checked_add(46).is_none_or(|value| value > end)
        || local.checked_add(30).is_none_or(|value| value > start)
        || data[central..central + 4] != [0x50, 0x4b, 0x01, 0x02]
        || data[local..local + 4] != [0x50, 0x4b, 0x03, 0x04]
        || u16_at(data, central + 8)? != u16_at(data, local + 6)?
        || u16_at(data, central + 10)? != u16_at(data, local + 8)?
    {
        return Err(ARCHIVE);
    }
    let central_name = central + 46 + u16_at(data, central + 28)?;
    let local_name = local + 30 + u16_at(data, local + 26)?;
    let local_extra = local_name + u16_at(data, local + 28)?;
    let central_extra = central_name + u16_at(data, central + 30)?;
    if central_extra + u16_at(data, central + 32)? > end
        || local_extra > start
        || data[central + 46..central_name] != data[local + 30..local_name]
        || file.data_start() != local_extra as u64
        || file
            .data_start()
            .checked_add(file.compressed_size())
            .is_none_or(|value| value > start as u64)
        || u16_at(data, central + 8)? & 0x41 != 0
        || u16_at(data, central + 34)? != 0
        || [central + 20, central + 24, central + 42]
            .iter()
            .any(|offset| u32_at(data, *offset) == Ok(u32::MAX as usize))
    {
        return Err(ARCHIVE);
    }
    check_extra(data, central_name, central_extra)?;
    check_extra(data, local_name, local_extra)
}

fn check_extra(data: &[u8], mut offset: usize, end: usize) -> Result<(), &'static str> {
    while offset < end {
        if offset + 4 > end || u16_at(data, offset)? == 1 {
            return Err(ARCHIVE);
        }
        offset += 4 + u16_at(data, offset + 2)?;
    }
    if offset == end {
        Ok(())
    } else {
        Err(ARCHIVE)
    }
}

fn u16_at(data: &[u8], offset: usize) -> Result<usize, &'static str> {
    Ok(u16::from_le_bytes(
        data.get(offset..offset + 2)
            .ok_or(ARCHIVE)?
            .try_into()
            .map_err(|_| ARCHIVE)?,
    ) as usize)
}

fn u32_at(data: &[u8], offset: usize) -> Result<usize, &'static str> {
    Ok(u32::from_le_bytes(
        data.get(offset..offset + 4)
            .ok_or(ARCHIVE)?
            .try_into()
            .map_err(|_| ARCHIVE)?,
    ) as usize)
}

#[test]
fn wechat_import_text_preserves_encoding_provenance_and_ignores_zip_attachments() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    let direct = prepare("input-001.txt", &[0xff, 0xfe, 0x60, 0x4f, 0x0a, 0]).unwrap();
    assert_eq!(direct.text, "你\n");
    assert_eq!(
        direct.manifest("input-001.txt", "sample")["sources"][0]["original_encoding"],
        "utf-16"
    );
    let old = prepare("input-001.txt", &[0xc4, 0xe3]).unwrap();
    assert_eq!(old.text, "你");
    assert_eq!(
        old.manifest("input-001.txt", "sample")["sources"][0]["original_encoding"],
        "gb18030"
    );

    let archive = |names: &[(&str, &[u8])]| {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in names {
            zip.start_file(
                *name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    };
    let chat = "样本\r\n第二行\n".as_bytes();
    let data = archive(&[("exports/chat.txt", chat), ("attachment.bin", &[1, 2])]);
    let normalized = prepare("input-001.zip", &data).unwrap();
    assert_eq!(normalized.text.as_bytes(), chat);
    let manifest = normalized.manifest("input-001.zip", &sha(&data));
    assert_eq!(
        manifest["sources"][0]["original_member"],
        "exports/chat.txt"
    );
    assert_eq!(manifest["sources"][0]["lines"], 2);
    assert_eq!(manifest["skipped_attachments"], 1);
    assert!(prepare(
        "input-001.zip",
        &archive(&[("first.txt", chat), ("second.txt", chat)])
    )
    .is_err());
    assert!(prepare("input-001.zip", &archive(&[("../text.txt", chat)])).is_err());
}
