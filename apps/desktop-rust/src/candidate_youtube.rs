use crate::file_identity::open_read_only;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const TARGET: &str = "darwin-arm64";
const RELATIVE: &str = "social-research/runtime/darwin-arm64";
const MANIFEST_LIMIT: u64 = 8 * 1024 * 1024;
const YOUTUBE_FILES: [&str; 3] = [
    "youtube/yt-dlp",
    "youtube/LICENSE",
    "youtube/THIRD_PARTY_LICENSES.txt",
];
const PINS: &str =
    include_str!("../../../packages/core/src/social-research/youtube-runtime-pins.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    target: String,
    python_version: String,
    files: BTreeMap<String, Entry>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Entry {
    File {
        bytes: u64,
        sha256: String,
        mode: u32,
    },
    Symlink {
        target: PathBuf,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    youtube_runtime: Option<Receipt>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    manifest_sha256: String,
    file_count: usize,
    logical_bytes: u64,
}

pub(super) fn verify_packaged(resources: &Path) -> Result<(), Box<dyn Error>> {
    let candidate: Candidate =
        serde_json::from_slice(&fs::read(resources.join("candidate.json"))?)?;
    let root = resources.canonicalize()?.join(RELATIVE);
    if let Some(expected) = candidate.youtube_runtime {
        if verify_registered(&root)? != expected {
            return Err("YouTube 下载组件与候选回执不符".into());
        }
    } else if root.try_exists()? {
        return Err("候选包缺少 YouTube 组件回执".into());
    }
    Ok(())
}

pub(crate) fn download_root(resources: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let root = resources.canonicalize()?.join(RELATIVE);
    if !root.try_exists()? {
        return Err("此工作台版本尚未随包提供 YouTube 下载组件".into());
    }
    verify_registered(&root)?;
    Ok(root)
}

fn verify_registered(root: &Path) -> Result<Receipt, Box<dyn Error>> {
    let pins: BTreeMap<String, String> = serde_json::from_str(PINS)?;
    let pin = pins.get(TARGET).ok_or("缺少已登记的 YouTube 组件版本")?;
    verify(root, pin)
}

fn verify(root: &Path, expected: &str) -> Result<Receipt, Box<dyn Error>> {
    if root.canonicalize()? != root {
        return Err("YouTube 下载组件目录包含外部链接".into());
    }
    let manifest_file = open_read_only(&root.join("manifest.json"))?;
    if !manifest_file.metadata()?.is_file() {
        return Err("YouTube 下载组件清单必须是普通文件".into());
    }
    let mut bytes = Vec::new();
    manifest_file
        .take(MANIFEST_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    if bytes.len() as u64 > MANIFEST_LIMIT || digest != expected {
        return Err("YouTube 下载组件清单不是固定版本".into());
    }
    let mut manifest: Manifest = serde_json::from_slice(&bytes)?;
    if manifest.schema_version != 1
        || manifest.target != TARGET
        || manifest.python_version != "3.13.17"
    {
        return Err("YouTube 下载组件版本不兼容".into());
    }
    manifest
        .files
        .retain(|name, _| name.starts_with("python/") || YOUTUBE_FILES.contains(&name.as_str()));
    if !manifest.files.contains_key("python/bin/python3")
        || !YOUTUBE_FILES
            .iter()
            .all(|name| matches!(manifest.files.get(*name), Some(Entry::File { .. })))
    {
        return Err("YouTube 下载组件缺少必要文件或许可证".into());
    }

    let file_count = manifest.files.len();
    let mut logical_bytes = bytes.len() as u64;
    for directory in ["python", "youtube"] {
        let directory = root.join(directory);
        if !fs::symlink_metadata(&directory)?.is_dir() {
            return Err("YouTube 下载组件目录不完整".into());
        }
        logical_bytes += verify_files(root, &directory, &mut manifest.files)?;
    }
    let python = fs::metadata(root.join("python/bin/python3"))?;
    if !manifest.files.is_empty() || !python.is_file() || python.permissions().mode() & 0o111 == 0 {
        return Err("YouTube 下载组件文件缺失或不可执行".into());
    }
    Ok(Receipt {
        manifest_sha256: digest,
        file_count,
        logical_bytes,
    })
}

fn verify_files(
    root: &Path,
    directory: &Path,
    expected: &mut BTreeMap<String, Entry>,
) -> Result<u64, Box<dyn Error>> {
    let mut total = 0;
    let python = root.join("python");
    for result in fs::read_dir(directory)? {
        let file = result?;
        let path = file.path();
        let relative = path
            .strip_prefix(root)?
            .to_str()
            .ok_or("YouTube 下载组件文件路径无效")?;
        if file.file_type()?.is_dir() {
            total += verify_files(root, &path, expected)?;
            continue;
        }
        match expected.remove(relative) {
            Some(Entry::File {
                bytes,
                sha256,
                mode,
            }) => {
                let mut input = open_read_only(&path)?;
                let metadata = input.metadata()?;
                if !metadata.is_file()
                    || metadata.len() != bytes
                    || metadata.permissions().mode() & 0o777 != mode
                {
                    return Err(format!("YouTube 下载组件文件不符：{relative}").into());
                }
                let mut hash = Sha256::new();
                if io::copy(&mut input, &mut hash)? != bytes
                    || format!("{:x}", hash.finalize()) != sha256
                {
                    return Err(format!("YouTube 下载组件文件摘要不符：{relative}").into());
                }
                total += bytes;
            }
            Some(Entry::Symlink { target }) => {
                if target.is_absolute()
                    || fs::read_link(&path)? != target
                    || !path.canonicalize()?.starts_with(&python)
                {
                    return Err(format!("YouTube 下载组件链接不符：{relative}").into());
                }
            }
            None => return Err(format!("YouTube 下载组件包含清单外文件：{relative}").into()),
        }
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map, Value};
    use std::os::unix::fs::symlink;

    #[test]
    fn youtube_candidate_checks_the_staged_tree_against_the_fixed_manifest() {
        let resources = tempfile::tempdir().unwrap();
        let root = resources.path().canonicalize().unwrap().join(RELATIVE);
        fs::create_dir_all(root.join("python/bin")).unwrap();
        fs::create_dir(root.join("youtube")).unwrap();
        let mut files = Map::<String, Value>::new();
        for name in YOUTUBE_FILES.into_iter().chain(["python/bin/python3.13"]) {
            let file = root.join(name);
            let mode = if name.starts_with("python/") {
                0o755
            } else {
                0o644
            };
            fs::write(&file, name).unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
            files.insert(
                name.into(),
                json!({ "kind": "file", "bytes": name.len(), "mode": mode,
                "sha256": format!("{:x}", Sha256::digest(name)) }),
            );
        }
        symlink("python3.13", root.join("python/bin/python3")).unwrap();
        files.insert(
            "python/bin/python3".into(),
            json!({ "kind": "symlink", "target": "python3.13" }),
        );
        files.insert(
            "packages/xhs/unused.py".into(),
            json!({ "kind": "file", "bytes": 0, "mode": 0o644, "sha256": "unused" }),
        );
        let bytes = serde_json::to_vec(&json!({ "schemaVersion": 1, "target": TARGET,
            "pythonVersion": "3.13.17", "files": files }))
        .unwrap();
        let pin = format!("{:x}", Sha256::digest(&bytes));
        fs::write(root.join("manifest.json"), bytes).unwrap();
        let receipt = verify(&root, &pin).unwrap();
        assert_eq!(receipt.file_count, 5);
        assert_eq!(receipt.manifest_sha256, pin);

        fs::write(root.join("python/unregistered.py"), "modified").unwrap();
        assert!(verify(&root, &pin)
            .err()
            .unwrap()
            .to_string()
            .contains("清单外文件"));
        fs::remove_file(root.join("python/unregistered.py")).unwrap();
        fs::write(
            root.join(YOUTUBE_FILES[0]),
            "x".repeat(YOUTUBE_FILES[0].len()),
        )
        .unwrap();
        assert!(verify(&root, &pin)
            .err()
            .unwrap()
            .to_string()
            .contains("摘要不符"));
    }
}
