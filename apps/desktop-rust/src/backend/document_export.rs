use super::rongjing::{copy_export_image, export_directory_is_current};
use crate::file_identity::{identify, open_read_only, Identity};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use serde::Serialize;
use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[cfg(target_os = "macos")]
#[path = "document_export/macos.rs"]
mod platform;
#[path = "document_export/office_package.rs"]
mod office_package;
#[path = "document_export/conversion.rs"]
mod conversion;
pub(crate) use conversion::Converter;
#[cfg(windows)]
#[path = "document_export/windows.rs"]
mod platform;

const MAX_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(crate) enum Format {
    Pdf,
    PowerPoint,
    Word,
}

impl Format {
    pub(crate) fn from_selection(value: &str) -> Result<Self, String> {
        match value {
            "pdf" => Ok(Self::Pdf),
            "ppt" => Ok(Self::PowerPoint),
            "word" => Ok(Self::Word),
            _ => Err("资料类型无效".into()),
        }
    }

    pub(crate) fn extensions(self) -> &'static [&'static str] {
        match self {
            Self::Pdf => &["pdf"],
            Self::PowerPoint => &["ppt", "pptx"],
            Self::Word => &["doc", "docx"],
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Export {
    directory: String,
    count: usize,
    documents: usize,
}

pub(crate) fn folder_documents(folder: &Path, format: Format) -> Result<Vec<PathBuf>, String> {
    let folder = dunce::canonicalize(folder).map_err(|_| "资料目录不可读取")?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(folder).map_err(|_| "资料目录不可读取")? {
        let entry = entry.map_err(|_| "资料目录不可读取")?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !entry.file_type().map_err(|_| "资料类型不可读取")?.is_file()
            || name.starts_with('.')
            || name.starts_with("~$")
        {
            continue;
        }
        let path = entry.path();
        if extension(&path, format).is_ok() {
            paths.push(path);
        }
    }
    paths.sort();
    Ok(paths)
}

pub(crate) struct SelectedDocument {
    path: PathBuf,
    file: File,
    metadata: Metadata,
    identity: Identity,
}

pub(crate) fn select_documents(
    paths: Vec<PathBuf>,
    format: Format,
) -> Result<Vec<SelectedDocument>, String> {
    paths
        .into_iter()
        .map(|path| {
            extension(&path, format)?;
            let file = open_read_only(&path).map_err(|_| "无法打开所选资料")?;
            let metadata = file.metadata().map_err(|_| "无法核对所选资料")?;
            let identity = identify(&file).map_err(|_| "无法核对所选资料")?;
            if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_BYTES {
                return Err("资料应为 512 MiB 以内的普通文件".into());
            }
            Ok(SelectedDocument {
                path,
                file,
                metadata,
                identity,
            })
        })
        .collect()
}

impl SelectedDocument {
    fn unchanged(&self) -> bool {
        open_read_only(&self.path).is_ok_and(|current| {
            identify(&current).ok().as_ref() == Some(&self.identity)
                && current.metadata().is_ok_and(|after| {
                    after.len() == self.metadata.len()
                        && after.modified().ok() == self.metadata.modified().ok()
                })
        })
    }
}

pub(crate) fn export(
    sources: Vec<SelectedDocument>,
    format: Format,
    max_pages: u32,
    directory: &Path,
    converter: Converter,
) -> Result<Export, String> {
    if sources.is_empty() {
        return Err("所选位置没有该类型的资料".into());
    }
    if !(1..=500).contains(&max_pages) {
        return Err("每份资料请选择导出 1 至 500 页".into());
    }
    let directory = dunce::canonicalize(directory).map_err(|_| "保存目录不可用")?;
    let selected =
        Dir::open_ambient_dir(&directory, ambient_authority()).map_err(|_| "保存目录不可用")?;
    let selected_id = identity(&selected)?;
    if !export_directory_is_current(&directory, &selected_id) {
        return Err("保存目录已变化".into());
    }
    let conversion = conversion::Plan::resolve(format, converter)?;

    let scratch = tempfile::Builder::new()
        .prefix("workbench-document-")
        .tempdir()
        .map_err(|_| "无法创建资料中转目录")?;
    let scratch_path = dunce::canonicalize(scratch.path()).map_err(|_| "资料中转目录不可用")?;
    let prepared = sources
        .into_iter()
        .enumerate()
        .map(|(index, source)| {
            let name = source
                .path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            prepare(source, format, max_pages, &scratch_path, index, &conversion)
                .map_err(|error| format!("{name}：{error}"))
        })
        .collect::<Result<Vec<_>, _>>()?;

    if !export_directory_is_current(&directory, &selected_id) {
        return Err("保存目录已变化".into());
    }
    let name = format!("资料页图-{}", Uuid::new_v4().simple());
    let result_path = directory.join(&name);
    let displayed_path = result_path.to_str().ok_or("保存目录名称无法显示")?;
    selected
        .create_dir(&name)
        .map_err(|_| "无法建立页图保存目录")?;
    let destination = selected
        .open_dir_nofollow(&name)
        .map_err(|_| "保存目录已变化")?;
    let destination_id = identity(&destination)?;
    let verify = || {
        export_directory_is_current(&directory, &selected_id)
            && export_directory_is_current(&result_path, &destination_id)
    };
    let save = || -> Result<usize, String> {
        let mut total = 0;
        for item in &prepared {
            if !verify() {
                return Err("保存目录已变化".into());
            }
            destination
                .create_dir(&item.name)
                .map_err(|_| "无法建立单份资料目录")?;
            let group = destination
                .open_dir_nofollow(&item.name)
                .map_err(|_| "保存目录已变化")?;
            let from = Dir::open_ambient_dir(&item.pages, ambient_authority())
                .map_err(|_| "无法读取已生成的页图")?;
            for page in 1..=item.count {
                let name = format!("{page}.png");
                copy_export_image(&from, Path::new(&name), &group, OsStr::new(&name))?;
                total += 1;
            }
        }
        if !verify() {
            return Err("保存目录已变化".into());
        }
        Ok(total)
    };
    let count = match save() {
        Ok(count) => count,
        Err(error) => {
            if verify() {
                return Err(format!("{error}。未完成的页图保存在 {displayed_path}"));
            }
            return Err(error);
        }
    };
    Ok(Export {
        directory: displayed_path.into(),
        count,
        documents: prepared.len(),
    })
}

struct Prepared {
    name: String,
    pages: PathBuf,
    count: u32,
}

pub(crate) fn with_presentation_pages<T>(
    path: PathBuf,
    limit: u32,
    receive: impl FnOnce(&Path, u32, &str) -> Result<T, String>,
) -> Result<T, String> {
    let name = path
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or("PPT 文件名无法读取")?
        .to_owned();
    let format = Format::PowerPoint;
    let source = select_documents(vec![path], format)?.pop().ok_or("请选择 PPT")?;
    let scratch = tempfile::Builder::new()
        .prefix("workbench-presentation-")
        .tempdir()
        .map_err(|_| "无法创建资料中转目录")?;
    let root = dunce::canonicalize(scratch.path()).map_err(|_| "资料中转目录不可用")?;
    // Render one extra page to distinguish a deck at the limit from a truncated deck.
    let conversion = conversion::Plan::resolve(format, Converter::Auto)?;
    let prepared = prepare(source, format, limit + 1, &root, 0, &conversion)?;
    if prepared.count > limit {
        return Err(format!("拼图每次最多导入 {limit} 页，请拆分 PPT 后再导入。"));
    }
    receive(&prepared.pages, prepared.count, &name)
}

fn prepare(
    mut source: SelectedDocument,
    format: Format,
    max_pages: u32,
    scratch: &Path,
    index: usize,
    conversion: &conversion::Plan,
) -> Result<Prepared, String> {
    let stage = scratch.join(format!("document-{index}"));
    let pages = stage.join("pages");
    fs::create_dir_all(&pages).map_err(|_| "无法准备中转目录")?;
    let extension = extension(&source.path, format)?;
    let staged = stage.join(format!("rongjing-{}.{extension}", Uuid::new_v4().simple()));
    if !source.unchanged() {
        return Err("所选资料已变化，请重新选择".into());
    }
    let mut copy = File::create_new(&staged).map_err(|_| "无法暂存资料")?;
    let copied = io::copy(&mut (&mut source.file).take(MAX_BYTES + 1), &mut copy)
        .map_err(|_| "无法暂存资料")?;
    if copied != source.metadata.len() || !source.unchanged() {
        return Err("读取期间资料已变化，请重新选择".into());
    }
    #[cfg(target_os = "macos")]
    if !matches!(format, Format::Pdf) {
        platform::preserve_quarantine(&source.file, &copy)?;
    }
    drop(copy);
    let pdf = match format {
        Format::Pdf => staged,
        _ => conversion.convert(&staged, &stage, format)?,
    };
    let pdf_metadata = fs::symlink_metadata(&pdf).map_err(|_| "Office 未生成 PDF")?;
    if !pdf_metadata.is_file() || pdf_metadata.len() == 0 || pdf_metadata.len() > MAX_BYTES {
        return Err("生成的 PDF 文件大小或类型无效".into());
    }
    let count = platform::render_pdf(&pdf, &pages, max_pages)?;
    if count == 0 || count > max_pages {
        return Err("PDF 页数无效".into());
    }
    let stem = source
        .path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy();
    let stem: String = stem
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '-'
            } else {
                c
            }
        })
        .take(55)
        .collect();
    let stem = stem.trim_matches([' ', '.']);
    let name = format!(
        "{:02}-{}",
        index + 1,
        if stem.is_empty() { "资料" } else { stem }
    );
    Ok(Prepared { name, pages, count })
}

pub(super) fn office_backends() -> Result<Vec<&'static str>, String> {
    conversion::available()
}

fn extension(path: &Path, format: Format) -> Result<String, String> {
    path.extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .filter(|value| format.extensions().contains(&value.as_str()))
        .ok_or_else(|| "资料类型与所选格式不符".into())
}

fn identity(dir: &Dir) -> Result<Identity, String> {
    dir.try_clone()
        .and_then(|dir| identify(&dir.into_std_file()))
        .map_err(|_| "保存目录无法核对".into())
}

fn run_tool(mut command: Command, task: &str, timeout: Duration) -> Result<String, String> {
    let mut stdout = tempfile::tempfile().map_err(|_| "无法保存转换回执")?;
    let mut stderr = tempfile::tempfile().map_err(|_| "无法保存转换回执")?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout.try_clone().map_err(|_| "无法保存转换回执")?)
        .stderr(stderr.try_clone().map_err(|_| "无法保存转换回执")?)
        .spawn()
        .map_err(|_| format!("无法启动{task}"))?;
    let deadline = Instant::now() + timeout;
    let output = |file: &mut File| -> String {
        use std::io::{Seek, SeekFrom};
        let mut buffer = Vec::new();
        if file.seek(SeekFrom::Start(0)).is_ok() {
            let _ = file.take(4096).read_to_end(&mut buffer);
        }
        String::from_utf8_lossy(&buffer).trim().to_owned()
    };
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(output(&mut stdout)),
            Ok(Some(status)) => {
                let detail = output(&mut stderr);
                return Err(if detail.is_empty() {
                    format!("{task}失败（{status}）")
                } else {
                    format!("{task}失败。{detail}")
                });
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(70)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{task}未完成"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_pages_preserve_order_size_and_source() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("样例.PDF");
        let pdf = sample_pdf();
        fs::write(&input, &pdf).unwrap();
        let output = temp.path().join("output");
        fs::create_dir(&output).unwrap();
        let export_pages = |limit| {
            let sources = select_documents(vec![input.clone()], Format::Pdf).unwrap();
            export(sources, Format::Pdf, limit, &output, Converter::Auto).unwrap()
        };
        let result = export_pages(2);
        let group = Path::new(&result.directory).join("01-样例");
        let first = image::open(group.join("1.png")).unwrap().into_rgb8();
        let second = image::open(group.join("2.png")).unwrap().into_rgb8();
        assert_eq!((result.documents, result.count), (1, 2));
        assert_eq!(first.dimensions(), (240, 160));
        assert_eq!(second.dimensions(), (120, 200));
        let upper = first.get_pixel(30, 25).0;
        let lower = first.get_pixel(30, 125).0;
        assert!(
            upper[0] > upper[2] && lower[2] > lower[0],
            "{upper:?} {lower:?}"
        );
        assert!(second.get_pixel(60, 100).0[1] > 200 && second.get_pixel(60, 100).0[0] < 30);
        assert_eq!(fs::read(&input).unwrap(), pdf);
        let capped = export_pages(1);
        assert_eq!(capped.count, 1);
        assert_ne!(result.directory, capped.directory);
        let sources = select_documents(vec![input.clone()], Format::Pdf).unwrap();
        fs::rename(&input, temp.path().join("previous.pdf")).unwrap();
        fs::write(&input, &pdf).unwrap();
        let error = export(sources, Format::Pdf, 1, &output, Converter::Auto).err().unwrap();
        assert!(error.contains("所选资料已变化"), "{error}");
    }

    fn sample_pdf() -> Vec<u8> {
        let stream = |contents: &str| {
            format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                contents.len(),
                contents
            )
        };
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".into(),
            "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /Resources <<>> /Contents 4 0 R >>".into(),
            stream("1 0 0 rg 0 40 120 40 re f\n0 0 1 rg 0 0 120 40 re f"),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /CropBox [10 10 110 70] /Rotate 90 /Resources <<>> /Contents 6 0 R >>".into(),
            stream("0 1 0 rg 0 0 120 80 re f"),
        ];
        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (index, object) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", index + 1, object));
        }
        let xref = pdf.len();
        pdf.push_str("xref\n0 7\n0000000000 65535 f \n");
        for offset in offsets {
            pdf.push_str(&format!("{offset:010} 00000 n \n"));
        }
        pdf.push_str(&format!(
            "trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
        ));
        pdf.into_bytes()
    }
}
