use super::Format;
use quick_xml::{events::Event, Reader};
use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const MAX_XML: u64 = 2 * 1024 * 1024;
const MAX_RELATIONSHIP_BYTES: u64 = 16 * MAX_XML;
const MAX_EXPANDED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const INVALID: &str = "无法确认 Office 文件格式，请用 Office 另存为不含宏的文件或 PDF";
const ACTIVE: &str = "资料含可能执行的 Office 内容，请用 Office 手动另存为 PDF 后导出页图";

pub(super) fn write_macro_free_copy(path: &Path, format: Format) -> Result<PathBuf, String> {
    let (extension, main_part, main_type) = match format {
        Format::PowerPoint => (
            "pptx",
            "/ppt/presentation.xml",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
        Format::Word => (
            "docx",
            "/word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        Format::Pdf => return Err(INVALID.into()),
    };
    if path.extension().and_then(|value| value.to_str()) != Some(extension) {
        return Err(
            "Mac 上的旧版 Office 二进制格式需先用 Office 转为不含宏的现代格式或 PDF".into(),
        );
    }
    let file = File::open(path).map_err(|_| INVALID)?;
    let mut archive = ZipArchive::new(file).map_err(|_| INVALID)?;
    let output = path.with_file_name(format!("office-{}.{extension}", Uuid::new_v4().simple()));
    let mut safe =
        ZipWriter::new(File::create_new(&output).map_err(|_| "无法准备 Office 转换副本")?);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut names = HashSet::new();
    let mut has_main_type = false;
    let mut remaining = MAX_RELATIONSHIP_BYTES;
    let mut expanded = 0;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| INVALID)?;
        let name = entry.name().to_owned();
        let lower = name.to_ascii_lowercase();
        if entry.enclosed_name().is_none()
            || entry.encrypted()
            || name.contains(['%', '\\'])
            || name.split('/').any(|part| matches!(part, ".." | "."))
            || !names.insert(lower.clone())
        {
            return Err(INVALID.into());
        }
        if (lower.ends_with(".bin") && !printer_settings(&lower)) || lower.contains("vbaproject") {
            return Err(ACTIVE.into());
        }
        let size = entry.size();
        if size > MAX_EXPANDED_BYTES - expanded {
            return Err("Office 资料解压后的内容过大".into());
        }
        expanded += size;
        if entry.is_dir() {
            continue;
        }
        // Write the exact parts checked below to a fresh archive. Office sees only
        // these parts, even when an input archive has ambiguous ZIP headers.
        safe.start_file(&name, options)
            .map_err(|_| "无法准备 Office 转换副本")?;
        let content_types = name == "[Content_Types].xml";
        if content_types || lower.ends_with(".rels") {
            if size > MAX_XML || size > remaining {
                return Err(INVALID.into());
            }
            let mut bytes = Vec::new();
            entry
                .take(size + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| INVALID)?;
            if bytes.len() as u64 != size {
                return Err(INVALID.into());
            }
            remaining -= size;
            if inspect_xml(&bytes, content_types, main_part, main_type)? {
                has_main_type = true;
            }
            safe.write_all(&bytes)
                .map_err(|_| "无法准备 Office 转换副本")?;
        } else if io::copy(&mut (&mut entry).take(size + 1), &mut safe).map_err(|_| INVALID)?
            != size
        {
            return Err(INVALID.into());
        }
    }
    if !has_main_type || !names.contains(&main_part[1..]) || !names.contains("_rels/.rels") {
        return Err(INVALID.into());
    }
    safe.finish().map_err(|_| "无法准备 Office 转换副本")?;
    Ok(output)
}

fn printer_settings(name: &str) -> bool {
    [
        "word/printersettings/printersettings",
        "ppt/printersettings/printersettings",
    ]
    .iter()
    .filter_map(|prefix| name.strip_prefix(prefix))
    .filter_map(|name| name.strip_suffix(".bin"))
    .any(|number| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
}

fn inspect_xml(
    bytes: &[u8],
    content_types: bool,
    main_part: &str,
    main_type: &str,
) -> Result<bool, String> {
    let mut reader = Reader::from_reader(bytes);
    let mut matched = false;
    loop {
        match reader.read_event().map_err(|_| INVALID)? {
            Event::Start(node) | Event::Empty(node) => {
                let mut part = None;
                let mut content = None;
                for attribute in node.attributes() {
                    let attribute = attribute.map_err(|_| INVALID)?;
                    let value = attribute.unescape_value().map_err(|_| INVALID)?;
                    match attribute.key.as_ref() {
                        b"PartName" if content_types => part = Some(value),
                        b"ContentType" | b"Type" => {
                            let lower = value.to_ascii_lowercase();
                            if [
                                "vbaproject",
                                "macroenabled",
                                "attachedtemplate",
                                "oleobject",
                                "activex",
                            ]
                            .iter()
                            .any(|kind| lower.contains(kind))
                            {
                                return Err(ACTIVE.into());
                            }
                            content = Some(value);
                        }
                        _ => (),
                    }
                }
                if content_types && part.as_deref() == Some(main_part) {
                    if matched || content.as_deref() != Some(main_type) {
                        return Err(INVALID.into());
                    }
                    matched = true;
                }
            }
            Event::DocType(_) => return Err(INVALID.into()),
            Event::Eof => return Ok(matched),
            _ => (),
        }
    }
}
