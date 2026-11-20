use super::{
    actual_dir, directory_current, image_at, metadata, numbered, read_limited, task, Backend, Host,
    Project, IMAGE_LIMIT,
};
use crate::file_identity::{identify, Identity};
use cap_std::fs::Dir;
use objc2::rc::{autoreleasepool, Retained};
use objc2_foundation::{NSFileManager, NSString, NSURL};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::File,
    io::ErrorKind,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
};

pub(super) fn verified(
    backend: &Backend,
    host: &Host,
    project: &Project,
    state: &mut Value,
    note_id: &str,
    screenshot: &str,
) -> Result<(), String> {
    let save = |state: &Value| {
        project.current(backend)?;
        host.save(
            &host.projects,
            &host.path.join("projects"),
            &project.name,
            state,
        )
    };
    autoreleasepool(|_| {
        let plan = (|| {
            let note = task::note_mut(state, note_id)?;
            if note["status"] != "verified" || !note["cleanup"].is_null() {
                return Err("原图移动已有记录，请核对原结果".to_owned());
            }
            let (proof, _) = task::review_proof(host, note, false, true)?;
            if proof.meta["sha256"] != screenshot {
                return Err("本次截图与确认时不符，原图保留".into());
            }
            Plan::new(note)
        })();
        let plan = match plan {
            Ok(plan) => plan,
            Err(error) => {
                task::note_mut(state, note_id)?["error"] = json!(error);
                save(state)?;
                return Err(error);
            }
        };
        task::note_mut(state, note_id)?["cleanup"] = plan.record();
        save(state)?;
        // Persist the directory entry as well as the file before moving originals.
        if unsafe { libc::fsync(host.projects.as_raw_fd()) } != 0 {
            return Err("原图移动记录尚未可靠保存，已停止移动".into());
        }
        let result = plan.recycle(|| project.current(backend), system_recycle);
        let note = task::note_mut(state, note_id)?;
        match &result {
            Ok(()) => {
                note["status"] = json!("completed");
                note["cleanup"]["state"] = json!("completed");
                note.as_object_mut()
                    .ok_or("原笔记记录格式无效")?
                    .remove("error");
            }
            Err(error) => {
                note["cleanup"]["state"] = json!("unknown");
                note["error"] = json!(error);
            }
        }
        save(state)?;
        result
    })
}

struct Plan {
    originals: Vec<Original>,
}

struct Original {
    path: PathBuf,
    name: String,
    parent: Dir,
    handle: File,
    identity: Identity,
    digest: String,
    reference: Retained<NSURL>,
    sidecar: Option<(String, Identity, Vec<u8>)>,
}

impl Plan {
    fn new(note: &Value) -> Result<Self, String> {
        let images = task::images(note)?;
        let paths = images
            .iter()
            .map(|image| {
                image["path"]
                    .as_str()
                    .map(PathBuf::from)
                    .ok_or("本次原图路径缺失")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let source = note["sourceDirectory"].as_str().map(Path::new);
        if let Some(directory) = source {
            super::valid_path(directory)?;
            if numbered(directory, &actual_dir(directory)?)? != paths {
                return Err("套图已变化，原图保留".into());
            }
        }
        let mut distinct = HashSet::new();
        let mut originals = Vec::with_capacity(paths.len());
        for (path, saved) in paths.into_iter().zip(images) {
            super::valid_path(&path)?;
            let parent = path.parent().ok_or("原图目录缺失")?;
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("原图名称无效")?
                .to_owned();
            let anchor = actual_dir(parent)?;
            let original = image_at(parent, &anchor, &path, false)?;
            if original.meta["sha256"] != saved["sha256"]
                || original.meta["extension"] != saved["extension"]
            {
                return Err("本次原图已变化，停止移动".into());
            }
            let identity = original.identity;
            let handle = metadata(&anchor, &name, IMAGE_LIMIT)?;
            if identify(&handle).ok().as_ref() != Some(&identity)
                || !distinct.insert((identity.device, identity.inode))
            {
                return Err("本次原图身份已变化或重复".into());
            }
            let reference = file_reference(&identity)?;
            let sidecar_name = format!("._{name}");
            let sidecar = if source.is_some() && !absent(&anchor, &sidecar_name)? {
                let (id, digest) = sidecar_identity(&anchor, &sidecar_name)?;
                Some((sidecar_name, id, digest))
            } else {
                None
            };
            let original = Original {
                path,
                name,
                parent: anchor,
                handle,
                identity,
                reference,
                sidecar,
                digest: original.meta["sha256"]
                    .as_str()
                    .ok_or("原图摘要缺失")?
                    .into(),
            };
            original.verify()?;
            originals.push(original);
        }
        Ok(Self { originals })
    }

    fn record(&self) -> Value {
        let targets: Vec<_> = self
            .originals
            .iter()
            .flat_map(|item| {
                std::iter::once(item.path.clone()).chain(
                    item.sidecar
                        .as_ref()
                        .map(|(name, _, _)| item.path.with_file_name(name)),
                )
            })
            .collect();
        json!({"state":"requested","targets":targets})
    }

    fn recycle(
        &self,
        current: impl Fn() -> Result<(), String>,
        move_to_trash: impl Fn(&NSURL) -> Result<(), String>,
    ) -> Result<(), String> {
        for item in &self.originals {
            current()?;
            item.verify()?;
            move_to_trash(&item.reference)?;
            let parent = item.path.parent().ok_or("原图目录缺失")?;
            directory_current(parent, &item.parent)?;
            if !absent(&item.parent, &item.name)? {
                return Err("同名文件仍在原处，请核对废纸篓".into());
            }
            if let Some((name, _, _)) = &item.sidecar {
                if !absent(&item.parent, name)? {
                    return Err("原图附加文件仍在原处，请核对废纸篓".into());
                }
            }
        }
        Ok(())
    }
}

impl Original {
    fn verify(&self) -> Result<(), String> {
        let parent = self.path.parent().ok_or("原图目录缺失")?;
        let image = image_at(parent, &self.parent, &self.path, false)?;
        if image.identity != self.identity
            || image.meta["sha256"] != self.digest
            || identify(&self.handle).ok().as_ref() != Some(&self.identity)
            || resolved_path(&self.reference).as_deref() != Some(self.path.as_path())
        {
            return Err("本次原图已变化，停止移动".into());
        }
        if let Some((name, id, bytes)) = &self.sidecar {
            let (actual_id, actual_bytes) = sidecar_identity(&self.parent, name)?;
            if &actual_id != id || &actual_bytes != bytes {
                return Err("本次原图附加文件已变化，停止移动".into());
            }
        }
        Ok(())
    }
}

fn sidecar_identity(dir: &Dir, name: &str) -> Result<(Identity, Vec<u8>), String> {
    use sha2::{Digest, Sha256};

    let file = metadata(dir, name, IMAGE_LIMIT)?;
    let id = identify(&file).map_err(|_| "原图附加文件无法核对")?;
    let bytes = read_limited(dir, name, IMAGE_LIMIT)?;
    let latest = metadata(dir, name, IMAGE_LIMIT)?;
    if identify(&latest).ok().as_ref() != Some(&id) || !bytes.starts_with(&[0, 5, 22, 7]) {
        return Err("图片附加文件已变化，原图保留".into());
    }
    Ok((id, Sha256::digest(bytes).to_vec()))
}

fn absent(dir: &Dir, name: &str) -> Result<bool, String> {
    match dir.symlink_metadata(name) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
        Err(_) => Err("无法确认原图或附加文件的位置".into()),
    }
}

pub(crate) fn file_reference(identity: &Identity) -> Result<Retained<NSURL>, String> {
    recycle_reference(identity, false)
}

pub(crate) fn recycle_reference(identity: &Identity, directory: bool) -> Result<Retained<NSURL>, String> {
    // Darwin's file-ID lookup keeps this conversion independent of the source file name.
    let by_id = format!("/.vol/{}/{}", identity.device, identity.inode);
    let meta = std::fs::metadata(&by_id).map_err(|_| "此磁盘无法按文件身份移动原图，原图保留")?;
    if !(if directory { meta.is_dir() } else { meta.is_file() })
        || meta.dev() != identity.device || meta.ino() != identity.inode
    {
        return Err("原图文件身份无法确认，原图保留".into());
    }
    let id_url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&by_id), directory);
    id_url
        .fileReferenceURL()
        .filter(|url| url.isFileReferenceURL())
        .ok_or_else(|| "系统无法绑定原图文件引用，原图保留".into())
}

pub(crate) fn resolved_path(url: &NSURL) -> Option<PathBuf> {
    Some(PathBuf::from(url.filePathURL()?.path()?.to_string()))
}

pub(crate) fn system_recycle(reference: &NSURL) -> Result<(), String> {
    let mut destination = None;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(reference, Some(&mut destination))
        .map_err(|_| "原图移入废纸篓的结果待核对")?;
    let destination = destination.as_deref().and_then(resolved_path);
    if destination.is_none() || resolved_path(reference) != destination {
        return Err("废纸篓未返回原图的位置，请核对移动结果".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn mobile_douyin_cleanup_binds_file_identity_and_preserves_other_files() {
    use std::fs;

    autoreleasepool(|_| {
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let image = root.join("0.png");
        let sidecar = root.join("._0.png");
        let relocated = root.join("original.png");
        let other = root.join("keep.txt");
        let recycled = root.join("recycled.png");
        let photo = b"\x89PNG\r\n\x1a\noriginal";
        fs::write(&image, photo).unwrap();
        fs::write(&other, b"preserve").unwrap();
        let dir = actual_dir(&root).unwrap();
        assert_eq!(unsafe { libc::fsync(dir.as_raw_fd()) }, 0);
        let meta = image_at(&root, &dir, &image, false).unwrap().meta;
        let note = json!({"runId":"0123abcd","images":[meta]});
        let plan = Plan::new(&note).unwrap();
        assert_eq!(plan.record()["targets"], json!([image]));
        assert_eq!(
            resolved_path(&plan.originals[0].reference),
            Some(image.clone())
        );
        fs::rename(&image, &relocated).unwrap();
        fs::write(&image, photo).unwrap();
        assert_eq!(
            resolved_path(&plan.originals[0].reference),
            Some(relocated.clone())
        );
        assert!(plan
            .recycle(|| Ok(()), |_| panic!("replacement must not be moved"))
            .is_err());
        assert!(Plan::new(&note).unwrap().record()["targets"]
            .as_array()
            .is_some());
        fs::rename(&image, root.join("replacement.png")).unwrap();
        fs::rename(&relocated, &image).unwrap();
        plan.recycle(
            || Ok(()),
            |reference| {
                fs::rename(resolved_path(reference).unwrap(), &recycled)
                    .map_err(|error| error.to_string())
            },
        )
        .unwrap();
        assert!(!image.exists() && !sidecar.exists());
        assert_eq!(fs::read(&other).unwrap(), b"preserve");
        assert_eq!(fs::read(&recycled).unwrap(), photo);
    });
}
