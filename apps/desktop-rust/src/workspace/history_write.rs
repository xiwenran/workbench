use super::*;
use sha2::{Digest, Sha256};
use std::io::Write;

pub(crate) fn save_reply(
    workspace: &Workspace,
    project: Option<&str>,
    thread: &str,
    turn: &str,
    message: &str,
    text: &str,
) -> Result<Value, Box<dyn Error>> {
    if text.len() as u64 > MAX_TEXT_PREVIEW {
        return Err("正文超过可保存的大小".into());
    }
    let project = match project {
        Some(id) => id.to_owned(),
        None => workspace.business(&workspace.projects()?)?["creation"]["id"]
            .as_str()
            .ok_or("内容创作目录不可用")?
            .to_owned(),
    };
    let (sources, _) = sources(workspace)?;
    let source = sources
        .into_iter()
        .find(|source| source.id == project)
        .ok_or("创作记录项目不可用")?;
    let root = Dir::open_ambient_dir(&source.root, ambient_authority())?;
    let directory = ensure_dir(&ensure_dir(&root, "content")?, "items")?;
    let origin = json!({"threadId":thread, "turnId":turn, "itemId":message});
    let digest = Sha256::digest(origin.to_string().as_bytes());
    let id = uuid::Builder::from_custom_bytes(digest[..16].try_into()?)
        .into_uuid()
        .to_string();
    let body_name = format!("{id}.md");
    let meta_name = format!("{id}.json");
    if let Some(bytes) = existing(&directory, &meta_name, MAX_METADATA)? {
        let meta: Value = serde_json::from_slice(&bytes)?;
        if meta["id"] != id || meta["source"] != origin {
            return Err("现有创作记录归属不符".into());
        }
        open_file(&directory, Path::new(&body_name))?;
    } else {
        let body = text.as_bytes();
        match existing(&directory, &body_name, MAX_TEXT_PREVIEW)? {
            None => write_record(&directory, &body_name, body, None)?,
            Some(previous) if previous == body => (),
            Some(_) => return Err("上次保存的正文已变化，请先核对文件".into()),
        }
        let title: String = text
            .lines()
            .find_map(|line| {
                let line = line.trim().trim_start_matches('#').trim();
                (!line.is_empty()).then_some(line)
            })
            .unwrap_or("会话正文")
            .chars()
            .take(200)
            .collect();
        let now = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_millis() as u64;
        let meta = json!({"id":id,"title":title,"createdAt":now,"status":"draft","source":origin});
        write_record(
            &directory,
            &meta_name,
            &serde_json::to_vec_pretty(&meta)?,
            None,
        )?;
    }
    let (source, _, item) = find(workspace, &project, &id)?;
    Ok(json!({"item":summary(&source, &item)}))
}

pub(crate) fn confirm(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<Value, Box<dyn Error>> {
    let (_, root, item) = find(workspace, project, id)?;
    if !item.confirmed {
        let content = ensure_dir(&root, "content")?;
        if crate::conversations::is_thread_id(id) {
            let items = content.open_dir_nofollow("items")?;
            let name = format!("{id}.json");
            let bytes = existing(&items, &name, MAX_METADATA)?.ok_or("缺少创作记录元数据")?;
            let mut meta: Value = serde_json::from_slice(&bytes)?;
            if meta["id"] != id {
                return Err("创作记录归属不符".into());
            }
            meta["status"] = json!("confirmed");
            write_record(
                &items,
                &name,
                &serde_json::to_vec_pretty(&meta)?,
                Some(&bytes),
            )?;
        } else {
            let name = "status.json";
            let bytes = existing(&content, name, MAX_METADATA)?;
            let mut status = match &bytes {
                Some(bytes) => serde_json::from_slice::<Value>(bytes)?,
                None => json!({}),
            };
            status
                .as_object_mut()
                .ok_or("成品确认记录格式无效")?
                .insert(id.to_owned(), json!("confirmed"));
            write_record(
                &content,
                name,
                &serde_json::to_vec_pretty(&status)?,
                bytes.as_deref(),
            )?;
        }
    }
    detail(workspace, project, id)
}

pub(in crate::workspace) fn ensure_dir(root: &Dir, name: &str) -> io::Result<Dir> {
    match root.create_dir(name) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error),
    }
    root.open_dir_nofollow(name)
}

pub(crate) fn existing(dir: &Dir, name: &str, limit: u64) -> io::Result<Option<Vec<u8>>> {
    match open_file(dir, Path::new(name)) {
        Ok(file) => read_limited(file, limit).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn write_record(
    dir: &Dir,
    name: &str,
    bytes: &[u8],
    previous: Option<&[u8]>,
) -> io::Result<()> {
    write_record_checked(dir, name, bytes, previous, || Ok(()))
}

pub(crate) fn write_record_checked(
    dir: &Dir,
    name: &str,
    bytes: &[u8],
    previous: Option<&[u8]>,
    current: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let temporary = format!(".history-{}.tmp", uuid::Uuid::new_v4());
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut write = dir.open_with(&temporary, &options)?;
        write.write_all(bytes)?;
        write.sync_all()?;
        drop(write);
        if existing(dir, name, MAX_TEXT_PREVIEW)?.as_deref() != previous {
            return Err(io::Error::other("创作记录已变化，请重新读取"));
        }
        current()?;
        if previous.is_none() {
            super::ingest::move_record_as(dir, dir, &temporary, name)
        } else {
            dir.rename(&temporary, dir, name)
        }
    })();
    if result.is_err() {
        match dir.remove_file(&temporary) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => (),
        }
    }
    result
}
