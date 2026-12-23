use super::{
    current_directory, directory, identify, is_thread_id, read_job, record_write, Anchor,
    Workspace, COLLECTIONS,
};
use crate::workspace::history::open_file;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom, Write},
    path::Path,
};

pub(crate) const VIDEO_LIMIT: u64 = 512 * 1024 * 1024;
pub(crate) const IMAGE_LIMIT: u64 = 20 * 1024 * 1024;

pub(crate) fn route(path: &str) -> Option<(&str, &str, usize, usize)> {
    fn index(value: &str, limit: usize) -> Option<usize> {
        if value.is_empty() || value.len() > 2 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse::<usize>().ok().filter(|value| *value < limit)
    }
    let mut parts = path.strip_prefix("/api/research/projects/")?.split('/');
    let project = parts.next().filter(|id| is_thread_id(id))?;
    if parts.next()? != "jobs" {
        return None;
    }
    let job = parts.next().filter(|id| is_thread_id(id))?;
    if parts.next()? != "downloads" {
        return None;
    }
    let row = index(parts.next()?, 10)?;
    if parts.next()? != "files" {
        return None;
    }
    let file = index(parts.next()?, 50)?;
    parts.next().is_none().then_some((project, job, row, file))
}

pub(crate) fn works_id(platform: &str, id: &str) -> bool {
    match platform {
        "xhs" => {
            id.len() == 24
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        }
        "douyin" => (10..=25).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit()),
        "youtube" => {
            id.len() == 11
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        }
        _ => false,
    }
}

fn media_type(row: &Value, name: &str) -> Option<&'static str> {
    let platform = row["platform"].as_str()?;
    let id = row["noteId"].as_str().filter(|id| works_id(platform, id))?;
    if platform == "youtube" && row["kind"] == "video" {
        return youtube_type(id, name);
    }
    if !matches!(platform, "xhs" | "douyin") {
        return None;
    }
    let file = name.strip_prefix(&format!("{platform}-{id}-"))?;
    let (page, extension) = file.split_once('.')?;
    let page = page
        .parse::<u8>()
        .ok()
        .filter(|page| (1..=50).contains(page))?;
    if file != format!("{page}.{extension}") {
        return None;
    }
    match (row["kind"].as_str()?, extension) {
        ("video", "mp4") => Some("video/mp4"),
        ("images", "jpg") => Some("image/jpeg"),
        ("images", "png") => Some("image/png"),
        ("images", "webp") => Some("image/webp"),
        ("images", "avif") => Some("image/avif"),
        _ => None,
    }
}

pub(super) fn youtube_type(id: &str, name: &str) -> Option<&'static str> {
    match name.strip_prefix(&format!("youtube-{id}."))? {
        "mkv" => Some("video/x-matroska"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mp3" => Some("audio/mpeg"),
        "json" => Some("application/json"),
        "en.vtt" | "zh.vtt" | "zh-Hans.vtt" | "zh-Hant.vtt" => Some("text/vtt"),
        _ => None,
    }
}

pub(crate) fn signature_matches(prefix: &[u8], mime: &str) -> bool {
    match mime {
        "image/jpeg" => prefix.starts_with(b"\xff\xd8\xff"),
        "image/png" => prefix.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/webp" => prefix.starts_with(b"RIFF") && prefix.get(8..12) == Some(b"WEBP"),
        "image/avif" => {
            prefix.get(4..8) == Some(b"ftyp")
                && matches!(prefix.get(8..12), Some(b"avif" | b"avis"))
        }
        "video/mp4" => prefix.get(4..8) == Some(b"ftyp"),
        "video/x-matroska" | "video/webm" => prefix.starts_with(b"\x1a\x45\xdf\xa3"),
        "audio/mpeg" => {
            prefix.starts_with(b"ID3")
                || prefix.starts_with(b"\xff")
                    && prefix.get(1).is_some_and(|byte| byte & 0xe0 == 0xe0)
        }
        "text/vtt" => {
            let prefix = prefix.strip_prefix(b"\xef\xbb\xbf").unwrap_or(prefix);
            prefix
                .strip_prefix(b"WEBVTT")
                .is_some_and(|rest| rest.first().is_some_and(u8::is_ascii_whitespace))
        }
        "application/json" => true,
        _ => false,
    }
}

pub(crate) struct MediaProof {
    pub extension: &'static str,
    pub mime: &'static str,
    pub bytes: u64,
    pub sha256: String,
}

#[allow(dead_code)]
pub(crate) struct SavedFile {
    pub file: File,
    pub name: String,
    pub mime: &'static str,
    pub size: u64,
}

pub(crate) fn open(
    workspace: &Workspace,
    project: &str,
    id: &str,
    row: usize,
    index: usize,
) -> Result<SavedFile, Box<dyn Error>> {
    if !is_thread_id(id) || row >= 10 || index >= 50 {
        return Err("下载记录编号无效".into());
    }
    let root = Anchor::open(workspace, project)?;
    let collections = directory(&root.dir, Path::new(COLLECTIONS))?;
    let dir = record_write::directory(&collections, id)?.ok_or("下载记录不可用")?;
    let identity = identify(&dir.try_clone()?.into_std_file())?;
    let location = root.path.join(COLLECTIONS).join(id);
    if !current_directory(&location, &identity) {
        return Err("下载所在目录已变化".into());
    }
    let job = read_job(&dir, project, id, None)?.ok_or("下载记录不可读取")?;
    if job["source"] != "downloads" {
        return Err("下载记录归属不一致".into());
    }
    let row = &job["downloads"][row];
    let entry = &row["files"][index];
    let name = entry["name"]
        .as_str()
        .filter(|name| !name.contains(['/', '\\', ':', '\0']))
        .ok_or("没有找到已下载文件")?;
    let mime = media_type(row, name)
        .filter(|mime| entry["mime"] == *mime)
        .ok_or("下载文件与作品归属不一致")?;
    let limit = if mime.starts_with("image/") {
        IMAGE_LIMIT
    } else {
        VIDEO_LIMIT
    };
    let size = entry["bytes"]
        .as_u64()
        .filter(|size| (12..=limit).contains(size))
        .ok_or("下载文件大小记录无效")?;
    let expected = entry["sha256"]
        .as_str()
        .filter(|sha| {
            sha.len() == 64
                && sha
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
        })
        .ok_or("下载文件校验记录无效")?;
    let mut file = open_file(&dir, Path::new(name))?;
    if file.metadata()?.len() != size {
        return Err("下载文件大小已变化，请核对项目文件".into());
    }
    // Hash and serve the same bytes even if an external editor changes the original.
    let mut snapshot = tempfile::tempfile()?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut bounded = (&mut file).take(size + 1);
    loop {
        let bytes = bounded.read(&mut buffer)?;
        if bytes == 0 {
            break;
        }
        hash.update(&buffer[..bytes]);
        snapshot.write_all(&buffer[..bytes])?;
    }
    if bounded.limit() != 1 || format!("{:x}", hash.finalize()) != expected {
        return Err("下载文件内容已变化，请核对项目文件".into());
    }
    snapshot.seek(SeekFrom::Start(0))?;
    if mime == "application/json" {
        serde_json::from_reader::<_, serde::de::IgnoredAny>(BufReader::new(&mut snapshot))
            .map_err(|_| "下载记录不是有效的 JSON 文件")?;
    } else {
        let mut prefix = [0u8; 16];
        let prefix = &mut prefix[..size.min(16) as usize];
        snapshot.read_exact(prefix)?;
        if !signature_matches(prefix, mime) {
            return Err("下载文件类型与所登记媒体不一致".into());
        }
    }
    snapshot.seek(SeekFrom::Start(0))?;
    root.check(workspace, project)?;
    if !current_directory(&location, &identity) {
        return Err("下载所在目录已变化".into());
    }
    Ok(SavedFile {
        file: snapshot,
        name: name.to_owned(),
        mime,
        size,
    })
}

#[cfg(test)]
#[test]
fn research_download_accepts_only_the_registered_media_file() {
    use serde_json::json;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let boot = workspace.bootstrap().unwrap();
    let project = &boot["businessWorkspaces"]["research"];
    let project_id = project["id"].as_str().unwrap();
    let job_id = uuid::Uuid::new_v4().to_string();
    let job_dir = Path::new(project["path"].as_str().unwrap())
        .join(COLLECTIONS)
        .join(&job_id);
    std::fs::create_dir_all(&job_dir).unwrap();
    let note = "0123456789abcdef01234567";
    let name = format!("xhs-{note}-1.jpg");
    let media = b"\xff\xd8\xff\xe0fixture registered output";
    let mut job = json!({"id":job_id,"projectId":project_id,"source":"downloads","status":"complete",
    "title":"已保存","message":"测试记录","warnings":[],"items":[],"createdAt":"2026-11-19T08:00:00Z",
    "downloads":[{"platform":"xhs","noteId":note,"kind":"images","files":[
        {"name":name,"mime":"image/jpeg","sha256":format!("{:x}", Sha256::digest(media)),"bytes":media.len()}
    ]}]});
    let write_job =
        |value: &Value| std::fs::write(job_dir.join("job.json"), value.to_string()).unwrap();
    write_job(&job);
    std::fs::write(job_dir.join(&name), media).unwrap();
    let endpoint = format!("/api/research/projects/{project_id}/jobs/{job_id}/downloads/0/files/0");
    assert_eq!(route(&endpoint), Some((project_id, job_id.as_str(), 0, 0)));
    let saved = open(&workspace, project_id, &job_id, 0, 0).unwrap();
    assert_eq!(saved.mime, "image/jpeg");
    let replacement = vec![0u8; media.len()];
    std::fs::write(job_dir.join(&name), &replacement).unwrap();
    let mut content = Vec::new();
    saved
        .file
        .take(saved.size)
        .read_to_end(&mut content)
        .unwrap();
    assert_eq!(content, media);
    assert!(open(&workspace, project_id, &job_id, 0, 1).is_err());
    assert!(open(&workspace, project_id, &job_id, 0, 0).is_err());
    job["downloads"][0]["files"][0]["sha256"] =
        json!(format!("{:x}", Sha256::digest(&replacement)));
    write_job(&job);
    assert!(open(&workspace, project_id, &job_id, 0, 0).is_err());
    job["downloads"][0]["files"][0]["name"] = json!("../accounts.json");
    write_job(&job);
    assert!(open(&workspace, project_id, &job_id, 0, 0).is_err());
}
