use super::*;
use crate::file_identity::{open_read_only, Identity};
use sha2::{Digest, Sha256};
use std::io::Seek;

#[derive(PartialEq, Eq, serde::Serialize)]
struct Stamp {
    identity: Identity,
    size: u64,
    modified_ns: u128,
    sha256: String,
}

impl Stamp {
    fn read(file: &File) -> Result<Self, Box<dyn Error>> {
        let identity = identify(file)?;
        let meta = file.metadata()?;
        if identity.links != 1 || !meta.is_file() {
            return Err("作品文件类型不可回收".into());
        }
        let mut input = file.try_clone()?;
        input.rewind()?;
        let mut input = input.take(meta.len().saturating_add(1));
        let mut digest = Sha256::new();
        let mut count = 0u64;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let bytes = input.read(&mut buffer)?;
            if bytes == 0 {
                break;
            }
            count += bytes as u64;
            digest.update(&buffer[..bytes]);
        }
        let stamp = Self {
            identity,
            size: meta.len(),
            modified_ns: meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos(),
            sha256: format!("{:x}", digest.finalize()),
        };
        if count != stamp.size || !stamp.matches_metadata(file)? {
            return Err("作品文件在读取期间发生变化".into());
        }
        Ok(stamp)
    }

    fn matches_metadata(&self, file: &File) -> Result<bool, Box<dyn Error>> {
        let meta = file.metadata()?;
        Ok(identify(file)? == self.identity
            && meta.is_file()
            && meta.len() == self.size
            && meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() == self.modified_ns)
    }
}

struct Plan {
    source: Source,
    root: Dir,
    root_id: Identity,
    item: Item,
    files: Vec<(PathBuf, Stamp)>,
    primary: usize,
    revision: String,
}

impl Plan {
    fn open(workspace: &Workspace, project: &str, id: &str) -> Result<Self, Box<dyn Error>> {
        Self::in_source(find_source(workspace, project)?, id)
    }

    fn in_source(source: Source, id: &str) -> Result<Self, Box<dyn Error>> {
        let (source, root, item) = find_in_source(source, id)?;
        let root_id = identify(&root.try_clone()?.into_std_file())?;
        if !current_directory(&source.root, &root_id) {
            return Err("作品项目目录已变化".into());
        }
        let mut paths = item.files.clone();
        let primary = paths.len();
        if crate::conversations::is_thread_id(id) {
            paths.push(Path::new("content/items").join(format!("{id}.json")));
        } else if id.starts_with("visual:") {
            let parent = Path::new("visuals");
            let edit = format!("edit-{}-{}.json", item.tool, item.timestamp);
            let key = (item.tool.as_str(), item.timestamp);
            for name in entries(&root, parent, false)? {
                let prompt = name
                    .strip_prefix("prompt-")
                    .filter(|name| name.ends_with(".md"));
                if name == edit || prompt.and_then(visual_key) == Some(key) {
                    paths.push(parent.join(name));
                }
            }
        } else if !id.starts_with("text-tool::") {
            return Err("只能回收已保存的创作记录".into());
        }
        let files = paths
            .into_iter()
            .map(|path| {
                let stamp = Stamp::read(&open_file(&root, &path)?)?;
                Ok::<_, Box<dyn Error>>((path, stamp))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let digest = serde_json::to_vec(&json!({
            "project":source.id,"id":id,"root":root_id,"confirmed":item.confirmed,"files":files,
        }))?;
        let revision = format!("{:x}", Sha256::digest(digest));
        Ok(Self {
            source,
            root,
            root_id,
            item,
            files,
            primary,
            revision,
        })
    }

    fn verify(&self, path: &Path, stamp: &Stamp) -> Result<(), Box<dyn Error>> {
        if !current_directory(&self.source.root, &self.root_id)
            || !stamp.matches_metadata(&open_file(&self.root, path)?)?
        {
            return Err("作品文件已变化，请重新打开记录".into());
        }
        Ok(())
    }

    fn run(&self, mut recycle: impl FnMut(&Path, &Stamp) -> Result<(), Box<dyn Error>>) -> Value {
        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for (index, (path, stamp)) in self.files.iter().enumerate() {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            let result = if index >= self.primary && !failed.is_empty() {
                Err("作品主文件仍有未移入项，相关记录先保留".into())
            } else {
                self.verify(path, stamp).and_then(|_| recycle(path, stamp))
            };
            match result {
                Ok(()) => moved.push(name),
                Err(error) => failed.push(json!({"name":name,"message":error.to_string()})),
            }
        }
        json!({"moved":moved,"failed":failed})
    }
}

pub(in crate::workspace) fn current_directory(path: &Path, identity: &Identity) -> bool {
    dunce::canonicalize(path).ok().as_deref() == Some(path)
        && open_read_only(path)
            .and_then(|file| identify(&file))
            .is_ok_and(|actual| actual.device == identity.device && actual.inode == identity.inode)
}

pub(crate) fn trash_preview(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<Value, Box<dyn Error>> {
    let plan = Plan::open(workspace, project, id)?;
    let files: Vec<_> = plan
        .files
        .iter()
        .filter_map(|(path, _)| path.file_name())
        .collect();
    let names: Vec<_> = files.iter().filter_map(|name| name.to_str()).collect();
    Ok(json!({"title":plan.item.title,"revision":plan.revision,"files":names}))
}

pub(crate) fn trash_item(
    workspace: &Workspace,
    project: &str,
    id: &str,
    revision: &str,
) -> Result<Value, Box<dyn Error>> {
    let source = find_source(workspace, project)?;
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "作品记录暂不可写")?;
    let plan = Plan::in_source(source, id)?;
    if plan.revision != revision {
        return Err("作品文件已变化，请重新确认".into());
    }
    recycle_plan(&plan, &workspace.app_data)
}

#[cfg(target_os = "macos")]
fn independent_staging(
    project: &Path,
    app_data: &Path,
    source: &Path,
    device: u64,
) -> Result<(Dir, PathBuf), Box<dyn Error>> {
    use std::os::unix::fs::MetadataExt;

    let app_data = dunce::canonicalize(app_data)?;
    let same_volume = |path: &Path| std::fs::metadata(path).is_ok_and(|meta| meta.dev() == device);
    let anchor = if !app_data.starts_with(project) && same_volume(&app_data) {
        app_data
    } else {
        source
            .ancestors()
            .take_while(|path| same_volume(path))
            .last()
            .filter(|path| !path.starts_with(project))
            .ok_or("此磁盘没有独立的作品回收暂存位置")?
            .to_owned()
    };
    let dir = Dir::open_ambient_dir(&anchor, ambient_authority())?;
    let id = identify(&dir.try_clone()?.into_std_file())?;
    if id.device != device || !current_directory(&anchor, &id) {
        return Err("作品回收暂存目录已变化".into());
    }
    Ok((dir, anchor))
}

#[cfg(target_os = "macos")]
fn recycle_plan(plan: &Plan, app_data: &Path) -> Result<Value, Box<dyn Error>> {
    use crate::backend::mobile_douyin::cleanup::{file_reference, resolved_path, system_recycle};
    use crate::file_identity::rename_relative_noclobber;
    use cap_std::fs::{DirBuilder, DirBuilderExt};

    Ok(objc2::rc::autoreleasepool(|_| {
        plan.run(|path, stamp| {
            let relative = path.parent().ok_or("作品路径无效")?;
            let name = path.file_name().ok_or("作品文件名无效")?;
            let parent = directory(&plan.root, relative)?;
            let parent_id = identify(&parent.try_clone()?.into_std_file())?;
            let absolute = plan.source.root.join(relative);
            if !current_directory(&absolute, &parent_id)
                || !stamp.matches_metadata(&open_file(&parent, Path::new(name))?)?
            {
                return Err("作品文件已变化，请重新确认".into());
            }
            let (anchor, anchor_path) = independent_staging(
                &plan.source.root,
                app_data,
                &absolute,
                stamp.identity.device,
            )?;
            let slot = format!(
                ".workbench-history-recycle-{}",
                uuid::Uuid::new_v4().simple()
            );
            anchor.create_dir_with(&slot, DirBuilder::new().mode(0o700))?;
            let stage = anchor.open_dir_nofollow(&slot)?;
            let stage_path = anchor_path.join(&slot);
            let stage_id = identify(&stage.try_clone()?.into_std_file())?;
            if !current_directory(&absolute, &parent_id)
                || !current_directory(&stage_path, &stage_id)
            {
                let _ = stage.remove_open_dir();
                return Err("作品或暂存位置已变化，原文件已保留".into());
            }
            if let Err(error) = rename_relative_noclobber(&parent, &stage, name) {
                let _ = stage.remove_open_dir();
                return Err(error.into());
            }
            let result = (|| -> Result<(), Box<dyn Error>> {
                let file = open_file(&stage, Path::new(name))?;
                if Stamp::read(&file)? != *stamp || !current_directory(&stage_path, &stage_id) {
                    return Err("暂存作品与已确认版本不符".into());
                }
                let reference =
                    file_reference(&stamp.identity).map_err(|_| "系统无法绑定作品文件")?;
                if resolved_path(&reference).as_deref() != Some(&stage_path.join(name)) {
                    return Err("暂存作品位置已变化".into());
                }
                system_recycle(&reference).map_err(|_| "系统废纸篓未确认移动结果".into())
            })();
            if result.is_err()
                && stage.symlink_metadata(name).is_ok()
                && rename_relative_noclobber(&stage, &parent, name).is_err()
            {
                return Err(format!("暂存作品未能放回，保留在 {}", stage_path.display()).into());
            }
            let _ = stage.remove_open_dir();
            result
        })
    }))
}

#[cfg(test)]
#[test]
fn history_trash_checks_revision_and_moves_only_members_of_the_confirmed_group() {
    use std::fs;

    let fixture = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(fixture.path()).unwrap();
    let projects = crate::profile::safe_subdir(&base, "projects").unwrap();
    let data = crate::profile::safe_subdir(&base, "appData").unwrap();
    let workspace = Workspace::new(data, projects);
    let created = workspace.create_project(&json!({"name":"课堂"})).unwrap();
    let project = created["project"]["id"].as_str().unwrap();
    let root = Path::new(created["project"]["path"].as_str().unwrap());
    let visuals = root.join("visuals");
    fs::create_dir(&visuals).unwrap();
    fs::write(root.join("content/normalized.md"), "当前正文").unwrap();
    let id = "visual:tuyan-cover::1700000000001";
    let main = "tuyan-cover-1700000000001-0.png";
    let prompt = "prompt-tuyan-cover-1700000000001-0.md";
    let edit = "edit-tuyan-cover-1700000000001.json";
    let unrelated = "tuyan-cover-1700000000002-0.png";
    for name in [main, prompt, edit, unrelated] {
        fs::write(visuals.join(name), name).unwrap();
    }
    let preview = trash_preview(&workspace, project, id).unwrap();
    assert_eq!(preview["files"], json!([main, edit, prompt]));
    let revision = preview["revision"].as_str().unwrap();
    let original_time = fs::metadata(visuals.join(main))
        .unwrap()
        .modified()
        .unwrap();
    let replacement = "x".repeat(main.len());
    fs::write(visuals.join(main), &replacement).unwrap();
    File::options()
        .write(true)
        .open(visuals.join(main))
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(original_time))
        .unwrap();
    assert!(trash_item(&workspace, project, id, revision)
        .unwrap_err()
        .to_string()
        .contains("已变化"));
    assert!(trash_preview(&workspace, project, "normalized").is_err());
    let plan = Plan::open(&workspace, project, id).unwrap();
    let bin = base.join("fixture-trash");
    fs::create_dir(&bin).unwrap();
    let result = plan.run(|path, _| {
        fs::rename(root.join(path), bin.join(path.file_name().unwrap()))?;
        Ok(())
    });
    assert_eq!(result["moved"], json!([main, edit, prompt]));
    assert!(result["failed"].as_array().unwrap().is_empty());
    assert_eq!(fs::read_to_string(bin.join(main)).unwrap(), replacement);
    assert!(trash_preview(&workspace, project, id).is_err());
    assert!(visuals.join(unrelated).is_file());
    assert!(root.join("content/normalized.md").is_file());
}

#[cfg(windows)]
fn recycle_plan(plan: &Plan, _: &Path) -> Result<Value, Box<dyn Error>> {
    use cap_std::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let home = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("用户目录不可用")?;
    let home = dunce::canonicalize(home)?;
    let home_dir = Dir::open_ambient_dir(&home, ambient_authority())?;
    let home_id = identify(&home_dir.try_clone()?.into_std_file())?;
    let (archive_root, archive_path) = if home_id.device == plan.root_id.device {
        (&home_dir, home.as_path())
    } else {
        (&plan.root, plan.source.root.as_path())
    };
    let trash = super::writes::ensure_dir(archive_root, ".Trash")?;
    let slot = format!("作品-{}", uuid::Uuid::new_v4().simple());
    trash.create_dir(&slot)?;
    let bucket = trash.open_dir_nofollow(&slot)?;
    let location = archive_path.join(".Trash").join(slot);
    let bucket_id = identify(&bucket.try_clone()?.into_std_file())?;
    let mut result = plan.run(|path, stamp| {
        let parent = directory(&plan.root, path.parent().ok_or("作品路径无效")?)?;
        let name = path.file_name().ok_or("作品文件名无效")?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .follow(FollowSymlinks::No)
            .access_mode(0x8000_0000 | 0x0001_0000)
            .share_mode(FILE_SHARE_READ);
        let file = parent.open_with(name, &options)?.into_std();
        if Stamp::read(&file)? != *stamp || !current_directory(&location, &bucket_id) {
            return Err("作品或废纸篓目录已变化".into());
        }
        if stamp.identity.device != bucket_id.device {
            return Err("作品与回收目录不在同一磁盘，原文件已保留".into());
        }
        crate::file_identity::rename_open_noclobber(&file, &bucket, name)?;
        Ok(())
    });
    if current_directory(&location, &bucket_id) {
        result["archiveDirectory"] = location.to_string_lossy().into_owned().into();
    }
    Ok(result)
}
