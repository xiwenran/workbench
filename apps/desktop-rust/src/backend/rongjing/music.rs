use super::{project_root, Backend};
use crate::backend::products::{
    ambient, child, directory_current, ensure_dir, metadata, read_limited,
};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub(super) const MAX_UPLOAD: u64 = 1024 * 1024 * 1024;
const INDEX_LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Track {
    root: PathBuf,
    stored: String,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) format: &'static str,
    pub(super) mime: &'static str,
}

impl Track {
    pub(super) fn location(&self) -> (&Path, &str) {
        (&self.root, &self.stored)
    }

    pub(super) fn stage(&self, directory: &Path) -> Result<NamedTempFile, String> {
        let root = ambient(&self.root)?;
        directory_current(&self.root, &root)?;
        let file = metadata(&root, &self.stored, MAX_UPLOAD)?;
        let mut local = tempfile::Builder::new()
            .tempfile_in(directory)
            .map_err(|_| "无法暂存本次配乐")?;
        let hash = hash_copy(file, &mut local).map_err(|_| "无法复制本次配乐")?;
        if hash != self.id {
            return Err("音乐文件与音乐库原记录不符".into());
        }
        local.flush().map_err(|_| "配乐暂存失败")?;
        Ok(local)
    }
}

pub(super) struct Playlist {
    tracks: Vec<Track>,
    pub(super) volume: u8,
}

impl Playlist {
    pub(super) fn load(root: &Path, input: &Value) -> Result<Self, String> {
        let mode = input
            .get("musicMode")
            .map_or(Some("none"), Value::as_str)
            .ok_or("配乐方式无效")?;
        let volume = input
            .get("musicVolume")
            .map_or(Some(35), Value::as_u64)
            .filter(|value| *value <= 100)
            .ok_or("配乐音量须为 0 至 100")? as u8;
        if mode == "none" {
            return Ok(Self {
                tracks: Vec::new(),
                volume,
            });
        }
        if !matches!(mode, "fixed" | "random") {
            return Err("配乐方式无效".into());
        }
        let list = input["musicIds"]
            .as_array()
            .filter(|ids| (1..=100).contains(&ids.len()))
            .ok_or("请选择配乐")?;
        let mut seen = HashSet::new();
        let mut ids = Vec::new();
        for id in list {
            let id = id
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("音乐库编号无效")?;
            if seen.insert(id) {
                ids.push(id);
            }
        }
        if mode == "fixed" && ids.len() != 1 {
            return Err("固定配乐请选择一首音乐".into());
        }
        let base = ambient(root)?;
        let dir = child(&base, "music")?.ok_or("音乐库还没有曲目")?;
        let location = root.join("music");
        directory_current(&location, &dir)?;
        let index = read_index(&dir)?;
        let tracks = ids
            .into_iter()
            .map(|id| track_from(&location, &dir, &index, id))
            .collect::<Result<_, _>>()?;
        Ok(Self { tracks, volume })
    }

    pub(super) fn pick(&self) -> Option<&Track> {
        if self.tracks.len() <= 1 {
            return self.tracks.first();
        }
        let id = uuid::Uuid::new_v4();
        let bytes = id.as_bytes()[..8].try_into().expect("UUID has eight bytes");
        self.tracks
            .get((u64::from_le_bytes(bytes) % self.tracks.len() as u64) as usize)
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn audio_format(extension: &str) -> Option<(&'static str, &'static str)> {
    match extension {
        "wav" => Some(("wav", "audio/wav")),
        "mp3" => Some(("mp3", "audio/mpeg")),
        "m4a" => Some(("mov", "audio/mp4")),
        "aac" => Some(("aac", "audio/aac")),
        "flac" => Some(("flac", "audio/flac")),
        "ogg" | "opus" => Some(("ogg", "audio/ogg")),
        "wma" => Some(("asf", "audio/x-ms-wma")),
        _ => None,
    }
}

fn read_index(dir: &Dir) -> Result<Value, String> {
    let index = match dir.symlink_metadata("library.json") {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(json!({"schema_version":1,"tracks":[]}))
        }
        Err(_) => return Err("音乐库索引无法读取".into()),
        Ok(_) => serde_json::from_slice::<Value>(&read_limited(dir, "library.json", INDEX_LIMIT)?)
            .map_err(|_| "音乐库索引损坏")?,
    };
    let mut ids = HashSet::new();
    if index["schema_version"] != 1
        || !index["tracks"].as_array().is_some_and(|tracks| {
            tracks.iter().all(|row| {
                row["id"]
                    .as_str()
                    .is_some_and(|id| valid_id(id) && ids.insert(id))
                    && row["id"] == row["sha256"]
                    && row["display_name"].is_string()
                    && row["duration"]
                        .as_f64()
                        .is_some_and(|secs| secs.is_finite() && secs > 0.0)
            })
        })
    {
        return Err("音乐库索引格式无效".into());
    }
    Ok(index)
}

fn dto(index: &Value) -> Value {
    json!({"tracks":index["tracks"].as_array().into_iter().flatten().map(|row|{
        let id=row["id"].as_str().unwrap_or_default();
        json!({"id":id,"name":row["display_name"],"duration":row["duration"],
            "previewUrl":format!("/api/rongjing/music/{id}/content")})
    }).collect::<Vec<_>>()})
}

fn track_from(root: &Path, dir: &Dir, index: &Value, id: &str) -> Result<Track, String> {
    if !valid_id(id) {
        return Err("音乐库编号无效".into());
    }
    let record = index["tracks"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["id"] == id)
        .ok_or("音乐库中没有所选曲目")?;
    let stored = record["stored"]
        .as_str()
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with('.')
                && !name
                    .chars()
                    .any(|ch| ch.is_control() || "/\\:".contains(ch))
        })
        .ok_or("音乐库文件路径无效")?;
    let (format, mime) = stored
        .rsplit_once('.')
        .and_then(|(_, ext)| audio_format(&ext.to_ascii_lowercase()))
        .ok_or("音乐库文件格式无效")?;
    metadata(dir, stored, MAX_UPLOAD)?;
    Ok(Track {
        root: root.into(),
        stored: stored.into(),
        id: id.into(),
        name: record["display_name"]
            .as_str()
            .ok_or("音乐条目名称无效")?
            .into(),
        format,
        mime,
    })
}

pub(super) fn list(root: &Path) -> Result<Value, String> {
    let Some(dir) = child(&ambient(root)?, "music")? else {
        return Ok(json!({"tracks":[]}));
    };
    directory_current(&root.join("music"), &dir)?;
    Ok(dto(&read_index(&dir)?))
}

pub(super) fn read(root: &Path, id: &str) -> Result<Track, String> {
    let dir = child(&ambient(root)?, "music")?.ok_or("音乐库还没有曲目")?;
    let path = root.join("music");
    directory_current(&path, &dir)?;
    track_from(&path, &dir, &read_index(&dir)?, id)
}

pub(in crate::backend) fn verify_tracks(root: &Path, ids: &[String]) -> Result<Value, String> {
    if ids.is_empty() || ids.len() > 100 {
        return Err("请提供 1 至 100 个音频素材编号".into());
    }
    let dir = child(&ambient(root)?, "music")?.ok_or("音乐库还没有曲目")?;
    let path = root.join("music");
    directory_current(&path, &dir)?;
    let index = read_index(&dir)?;
    let mut matched = Vec::with_capacity(ids.len());
    for id in ids {
        let track = track_from(&path, &dir, &index, id)?;
        matched.push(json!({
            "id": track.id,
            "name": track.name,
            "previewUrl": format!("/api/rongjing/music/{}/content", track.id),
        }));
    }
    Ok(json!({
        "imported": matched,
        "tracks": dto(&index)["tracks"],
    }))
}

pub(in crate::backend) fn import_file(
    backend: &Backend,
    project: &str,
    file: &Path,
) -> Result<Value, String> {
    if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let selected = project_root(backend, project)?;
    let canonical = dunce::canonicalize(file).map_err(|_| "所选音频文件不可读取")?;
    let name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.starts_with('.')
                && name.len() <= 720
                && !name.chars().any(|ch| ch.is_control() || "/\\".contains(ch))
        })
        .ok_or("音频文件名称无效")?
        .to_owned();
    let meta = std::fs::metadata(&canonical).map_err(|_| "所选音频文件不可读取")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 512 * 1024 * 1024 {
        return Err("请选择 512 MB 以内的普通音频或视频文件".into());
    }
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .ok_or("音频文件缺少扩展名")?;
    let before = list(&backend.engine.app_data.join("rongjing"))
        .ok()
        .and_then(|v| v["tracks"].as_array().cloned())
        .unwrap_or_default();
    let before_ids: HashSet<String> = before
        .iter()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    let list_result = import(
        backend,
        &backend.engine.app_data,
        project,
        &selected,
        &name,
        &canonical,
    )?;
    let stem = Path::new(&name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("音乐");
    let imported_track = list_result["tracks"]
        .as_array()
        .and_then(|rows| {
            rows.iter()
                .find(|row| {
                    row["id"]
                        .as_str()
                        .is_some_and(|id| !before_ids.contains(id))
                })
                .or_else(|| {
                    if audio_format(&ext).is_some() {
                        File::open(&canonical)
                            .ok()
                            .and_then(|fp| hash_copy(fp, io::sink()).ok())
                            .and_then(|digest| rows.iter().find(|row| row["id"] == digest))
                    } else {
                        None
                    }
                })
                .or_else(|| rows.iter().rev().find(|row| row["name"] == stem))
        })
        .cloned();
    let asset_id = imported_track
        .as_ref()
        .and_then(|row| row["id"].as_str())
        .unwrap_or_default()
        .to_owned();
    Ok(json!({
        "assetId": asset_id,
        "name": name,
        "kind": "audio",
        "bytes": meta.len(),
        "track": imported_track,
        "tracks": list_result["tracks"],
    }))
}

pub(super) fn import(
    backend: &Backend,
    app_root: &Path,
    project: &str,
    selected: &Path,
    name: &str,
    source: &Path,
) -> Result<Value, String> {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .ok_or("音乐文件缺少类型")?;
    if name.len() > 720
        || name.chars().any(|ch| ch.is_control() || "/\\".contains(ch))
        || name.starts_with('.')
    {
        return Err("请选择有效的音乐或视频文件".into());
    }
    let (input_format, extract) = match audio_format(&ext) {
        Some((format, _)) => (format, false),
        None => match ext.as_str() {
            "mp4" | "mov" | "m4v" => ("mov", true),
            "mkv" | "webm" => ("matroska", true),
            "avi" => ("avi", true),
            _ => return Err("音乐来源格式不支持".into()),
        },
    };
    if project_root(backend, project)? != selected {
        return Err("原融景项目已变化".into());
    }
    let base = ensure_dir(&ambient(app_root)?, "rongjing")?;
    let dir = ensure_dir(&base, "music")?;
    let root = app_root.join("rongjing/music");
    directory_current(&root, &dir)?;
    let incoming = ensure_dir(&dir, "incoming")?;
    let staging = root.join("incoming");
    directory_current(&staging, &incoming)?;
    let output_ext = if extract { "m4a" } else { &ext };
    let mut stage = tempfile::Builder::new()
        .suffix(&format!(".{output_ext}"))
        .tempfile_in(&staging)
        .map_err(|_| "音乐文件无法暂存")?;
    let (duration, codec) = crate::media::video::prepare_rongjing_music(
        &backend.engine.resources_dir,
        source,
        input_format,
        extract.then(|| stage.path()),
    )
    .map_err(|error| error.to_string())?;
    let digest = if extract {
        hash_copy(
            File::open(stage.path()).map_err(|_| "无法读取已提取音轨")?,
            io::sink(),
        )
    } else {
        hash_copy(
            File::open(source).map_err(|_| "无法读取原音乐文件")?,
            &mut stage,
        )
    }
    .map_err(|_| "音乐文件读写失败或超过限制")?;
    stage
        .as_file_mut()
        .sync_all()
        .map_err(|_| "音乐文件暂存失败")?;

    let _guard = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| "音乐库暂不可用")?;
    if project_root(backend, project)? != selected
        || backend.closing.load(std::sync::atomic::Ordering::Acquire)
    {
        return Err("原融景项目已变化".into());
    }
    directory_current(&root, &dir)?;
    let mut index = read_index(&dir)?;
    if index["tracks"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|row| row["id"] == digest))
    {
        track_from(&root, &dir, &index, &digest)?;
        return Ok(dto(&index));
    }
    let stored = format!("{digest}.{output_ext}");
    match dir.symlink_metadata(&stored) {
        Ok(_) => {
            let recovered = hash_copy(metadata(&dir, &stored, MAX_UPLOAD)?, io::sink())
                .map_err(|_| "原音乐文件无法核对")?;
            if recovered != digest {
                return Err("已有音乐文件内容与编号不符".into());
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            directory_current(&staging, &incoming)?;
            stage
                .persist_noclobber(root.join(&stored))
                .map_err(|_| "音乐文件无法登记")?;
        }
        Err(_) => return Err("无法核对已有音乐文件".into()),
    }
    let stamp = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| "无法记录音乐导入时间")?;
    index["tracks"]
        .as_array_mut()
        .ok_or("音乐库索引格式无效")?
        .push(json!({"id":digest,"sha256":digest,
        "display_name":Path::new(name).file_stem().and_then(|name|name.to_str()).unwrap_or("音乐"),
        "stored":stored,"duration":duration,"codec":codec,
        "source_kind":if extract{"video"}else{"audio"},"imported_at":stamp}));
    crate::workspace::write_json(&root.join("library.json"), &index)
        .map_err(|_| "音乐库索引保存失败")?;
    Ok(dto(&index))
}

pub(super) fn hash_copy(mut source: impl Read, mut output: impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let received = source.read(&mut buffer)?;
        if received == 0 {
            break;
        }
        total += received as u64;
        if total > MAX_UPLOAD {
            return Err(io::Error::other("音乐文件超过 1 GiB"));
        }
        let data = &buffer[..received];
        hash.update(data);
        output.write_all(data)?;
    }
    if total == 0 {
        return Err(io::Error::other("音乐文件为空"));
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
#[test]
fn rongjing_music_reads_the_legacy_index_and_stages_only_the_verified_track() {
    let store = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(store.path()).unwrap();
    let library = root.join("music");
    std::fs::create_dir(&library).unwrap();
    let bytes = b"music input";
    let id = format!("{:x}", Sha256::digest(bytes));
    let stored = format!("{}-音乐.wav", &id[..16]);
    std::fs::write(library.join(&stored), bytes).unwrap();
    crate::workspace::write_json(&library.join("library.json"),&json!({"schema_version":1,"tracks":[{
        "id":id,"sha256":id,"stored":stored,"display_name":"音乐","duration":2.4,"source_kind":"audio",
    }]})).unwrap();
    let playlist = Playlist::load(
        &root,
        &json!({"musicMode":"fixed","musicIds":[id],"musicVolume":45}),
    )
    .unwrap();
    assert_eq!(playlist.volume, 45);
    let track = playlist.pick().unwrap();
    let staged = track.stage(&root).unwrap();
    assert_eq!(std::fs::read(staged.path()).unwrap(), bytes);
    assert_eq!(list(&root).unwrap()["tracks"][0]["name"], "音乐");
    std::fs::write(library.join(stored), b"different").unwrap();
    assert!(track.stage(&root).is_err());
}
