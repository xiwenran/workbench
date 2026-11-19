use super::{check_running, office_package, platform, run_tool, Format, StopToken};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Converter {
    Auto,
    Native,
    LibreOffice,
}

impl Converter {
    pub(crate) fn from_selection(value: Option<&str>, format: Format) -> Result<Self, String> {
        match (value.unwrap_or("auto"), native_key(format)) {
            ("auto", _) => Ok(Self::Auto),
            ("libreoffice", Some(_)) => Ok(Self::LibreOffice),
            (choice, Some(native)) if choice == native => Ok(Self::Native),
            _ => Err("转换方式与所选资料类型不匹配".into()),
        }
    }
}

fn native_key(format: Format) -> Option<&'static str> {
    match format {
        Format::PowerPoint => Some(platform::POWERPOINT),
        Format::Word => Some(platform::WORD),
        Format::Pdf => None,
    }
}

pub(super) struct Installed {
    pub(super) powerpoint: bool,
    pub(super) word: bool,
    pub(super) libreoffice: Option<PathBuf>,
}

pub(super) fn installed_executable(path: PathBuf) -> Option<PathBuf> {
    let canonical = dunce::canonicalize(&path).ok()?;
    (canonical == path && canonical.is_file()).then_some(canonical)
}

pub(super) fn available() -> Result<Vec<&'static str>, String> {
    let installed = platform::installed()?;
    Ok([
        (installed.powerpoint, platform::POWERPOINT),
        (installed.word, platform::WORD),
        (installed.libreoffice.is_some(), "libreoffice"),
    ]
    .into_iter()
    .filter_map(|(detected, key)| detected.then_some(key))
    .collect())
}

#[derive(Default)]
pub(super) struct Plan {
    native: bool,
    libreoffice: Option<PathBuf>,
}

impl Plan {
    pub(super) fn resolve(format: Format, choice: Converter) -> Result<Self, String> {
        if matches!(format, Format::Pdf) {
            return Ok(Self::default());
        }
        Self::choose(format, choice, platform::installed()?)
    }

    fn choose(format: Format, choice: Converter, installed: Installed) -> Result<Self, String> {
        let native = choice != Converter::LibreOffice
            && match format {
                Format::PowerPoint => installed.powerpoint,
                Format::Word => installed.word,
                Format::Pdf => false,
            };
        let libreoffice = if choice == Converter::Native {
            None
        } else {
            installed.libreoffice
        };
        if !native && libreoffice.is_none() {
            return Err(match choice {
                Converter::Auto => "未检测到可转换此资料的 Microsoft Office 或 LibreOffice",
                Converter::Native => "指定的 Microsoft Office 当前不可用",
                Converter::LibreOffice => "未检测到 LibreOffice",
            }
            .into());
        }
        Ok(Self {
            native,
            libreoffice,
        })
    }

    pub(super) fn convert(
        &self,
        input: &Path,
        directory: &Path,
        format: Format,
        stop: &StopToken,
    ) -> Result<PathBuf, String> {
        check_running(stop)?;
        let native_error = if self.native {
            let output = directory.join("document.pdf");
            let converted = platform::convert_office(input, &output, format, stop);
            check_running(stop)?;
            match converted {
                Ok(())
                    if fs::symlink_metadata(&output)
                        .is_ok_and(|info| info.is_file() && info.len() > 0) =>
                {
                    return Ok(output)
                }
                Ok(()) => Some("Microsoft Office 未生成 PDF".to_owned()),
                Err(error) => Some(error),
            }
        } else {
            None
        };
        let Some(executable) = &self.libreoffice else {
            return Err(native_error.unwrap_or_else(|| "资料转换软件不可用".into()));
        };
        check_running(stop)?;
        let converted = libreoffice(executable, input, directory, format, stop);
        check_running(stop)?;
        converted.map_err(|error| match native_error {
            Some(native) => format!("{native}。LibreOffice 也未能转换。{error}"),
            None => error,
        })
    }
}

const CONVERSION_PROFILE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableOLEAutomation" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
  </item>
</oor:items>"#;

fn libreoffice(
    executable: &Path,
    input: &Path,
    stage: &Path,
    format: Format,
    stop: &StopToken,
) -> Result<PathBuf, String> {
    let executable =
        installed_executable(executable.to_owned()).ok_or("LibreOffice 安装位置已变化")?;
    let safe = office_package::write_standalone_copy(input, format)?;
    #[cfg(target_os = "macos")]
    {
        let original = fs::File::open(input).map_err(|_| "无法读取资料的 macOS 下载来源标记")?;
        let copy = fs::File::options()
            .write(true)
            .open(&safe)
            .map_err(|_| "无法保留资料的 macOS 下载来源标记")?;
        platform::preserve_quarantine(&original, &copy)?;
    }
    let profile = stage.join("libreoffice-profile");
    fs::create_dir(&profile)
        .and_then(|_| fs::create_dir(profile.join("user")))
        .map_err(|_| "无法创建 LibreOffice 临时配置")?;
    fs::write(
        profile.join("user/registrymodifications.xcu"),
        CONVERSION_PROFILE,
    )
    .map_err(|_| "无法保存 LibreOffice 临时配置")?;
    let profile =
        tauri::Url::from_directory_path(profile).map_err(|_| "LibreOffice 配置路径无效")?;
    let output = stage.join("libreoffice-pdf");
    fs::create_dir(&output).map_err(|_| "无法创建 LibreOffice 输出目录")?;
    let mut command = Command::new(executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
        .current_dir(stage)
        .arg(format!("-env:UserInstallation={profile}"))
        .args([
            "--headless",
            "--norestore",
            "--convert-to",
            "pdf",
            "--outdir",
        ])
        .arg(&output)
        .arg(&safe);
    check_running(stop)?;
    run_tool(command, "LibreOffice 导出 PDF", Duration::from_secs(180))?;
    Ok(output
        .join(safe.file_name().ok_or("LibreOffice 资料名称无效")?)
        .with_extension("pdf"))
}

#[cfg(test)]
#[test]
fn document_conversion_uses_only_compatible_detected_backends() {
    let installed = || Installed {
        powerpoint: true,
        word: false,
        libreoffice: Some(PathBuf::from("fixture-soffice")),
    };
    let ppt = Plan::choose(Format::PowerPoint, Converter::Auto, installed()).unwrap();
    assert!(ppt.native && ppt.libreoffice.is_some());
    let word = Plan::choose(Format::Word, Converter::Auto, installed()).unwrap();
    assert!(!word.native && word.libreoffice.is_some());
    assert!(Plan::choose(Format::Word, Converter::Native, installed()).is_err());
    let explicit = Plan::choose(Format::PowerPoint, Converter::LibreOffice, installed()).unwrap();
    assert!(!explicit.native && explicit.libreoffice.is_some());
    assert!(Converter::from_selection(Some(platform::WORD), Format::PowerPoint).is_err());
    assert!(Converter::from_selection(Some("libreoffice"), Format::Pdf).is_err());
}

#[cfg(test)]
#[test]
#[ignore = "requires a local LibreOffice installation"]
fn document_conversion_local_libreoffice_exports_a_selected_word_page() {
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let source = root.join("资料样例.docx");
    let mut doc = ZipWriter::new(fs::File::create_new(&source).unwrap());
    for (name, xml) in [
        ("[Content_Types].xml", "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>"),
        ("_rels/.rels", "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>"),
        ("word/document.xml", "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>资料页图测试</w:t></w:r></w:p><w:sectPr><w:pgSz w:w=\"4320\" w:h=\"2880\"/></w:sectPr></w:body></w:document>"),
    ] {
        doc.start_file(name, SimpleFileOptions::default()).unwrap();
        doc.write_all(xml.as_bytes()).unwrap();
    }
    doc.finish().unwrap();
    let original = fs::read(&source).unwrap();
    let selection = super::select_documents(vec![source.clone()], Format::Word).unwrap();
    let result = super::export(
        selection,
        Format::Word,
        1,
        &root,
        Converter::LibreOffice,
        &StopToken::default(),
    )
    .unwrap();
    assert_eq!(result.count, 1);
    assert!(image::open(Path::new(&result.directory).join("01-资料样例/1.png")).is_ok());
    assert_eq!(fs::read(&source).unwrap(), original);
}
