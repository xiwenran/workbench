use super::{
    writes::{ensure_dir, existing, write_record},
    *,
};
use sha2::{Digest, Sha256};

pub(crate) fn save_generated(
    workspace: &Workspace,
    project: &str,
    cwd: &Path,
    thread: &str,
    turn: &str,
    settings: &Value,
    items: &[&Value],
    read_image: impl Fn(&Value) -> Result<(Vec<u8>, &'static str), String>,
) -> Result<Value, Box<dyn Error>> {
    let (sources, _) = sources(workspace)?;
    let project = sources
        .into_iter()
        .find(|source| source.id == project && source.root == cwd)
        .ok_or("生成图片的原项目不可用")?;
    let skill = settings["skillName"].as_str().ok_or("图片创作类型无效")?;
    crate::visual::catalog(skill)?;
    if items.len() > 64 {
        return Err("本回合生成图片过多，请分批创作".into());
    }
    let mut used = HashSet::new();
    for item in items {
        let id = item["id"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 512)
            .ok_or("原生图片编号无效")?;
        if !used.insert(id) {
            return Err("同一回合的图片编号重复".into());
        }
    }
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "图片项目暂不可写")?;
    let root = Dir::open_ambient_dir(&project.root, ambient_authority())?;
    let dir = ensure_dir(&root, "visuals")?;
    let identity =
        json!({"projectId":project.id,"threadId":thread,"turnId":turn,"skillName":skill});
    let key = Sha256::digest(identity.to_string().as_bytes());
    let ledger_name = format!(".native-visual-{key:x}.json");
    let prior = existing(&dir, &ledger_name, MAX_METADATA)?;
    let (previous, timestamp) = if let Some(bytes) = prior {
        let receipt: Value = serde_json::from_slice(&bytes)?;
        if receipt["origin"] != identity {
            return Err("已保存的图片成品归属不符".into());
        }
        let time = receipt["timestamp"]
            .as_u64()
            .filter(|time| *time >= 1_000_000_000)
            .ok_or("图片成品时间无效")?;
        if let Some(files) = receipt["files"].as_array() {
            return final_group(&dir, &project.id, skill, time, files);
        }
        (bytes, time)
    } else {
        let time = next_group(&dir, skill)?;
        let bytes = serde_json::to_vec(&json!({"origin":identity,"timestamp":time}))?;
        write_record(&dir, &ledger_name, &bytes, None)?;
        (bytes, time)
    };
    let mut files = Vec::new();
    let mut paths = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let (bytes, extension) = read_image(item)?;
        let name = format!("{skill}-{timestamp}-{index:02}.{extension}");
        match existing(&dir, &name, crate::visual_output::MAX_IMAGE_BYTES)? {
            None => write_record(&dir, &name, &bytes, None)?,
            Some(previous) if previous == bytes => (),
            Some(_) => return Err("已保存的图片已变化，请核对后重试".into()),
        }
        paths.push(project.root.join("visuals").join(&name));
        files.push(json!({"name":name,"itemId":item["id"]}));
    }
    let metadata_name = format!("edit-{skill}-{timestamp}.json");
    let mut metadata = settings.clone();
    metadata["schemaVersion"] = 1.into();
    metadata["projectId"] = project.id.clone().into();
    metadata["imagePaths"] = json!(paths);
    metadata["promptFilePaths"] = json!([]);
    let bytes = serde_json::to_vec_pretty(&metadata)?;
    match existing(&dir, &metadata_name, MAX_METADATA)? {
        None => write_record(&dir, &metadata_name, &bytes, None)?,
        Some(previous) if previous == bytes => (),
        Some(_) => return Err("已保存的图片创作参数已变化".into()),
    }
    let complete =
        serde_json::to_vec(&json!({"origin":identity,"timestamp":timestamp,"files":files}))?;
    write_record(&dir, &ledger_name, &complete, Some(&previous))?;
    final_group(&dir, &project.id, skill, timestamp, &files)
}

fn next_group(dir: &Dir, skill: &str) -> io::Result<u64> {
    let mut timestamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_millis() as u64;
    let mut existing = HashSet::new();
    for entry in dir.entries()? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if let Some((group, time)) = visual_key(name) {
            if group == skill {
                existing.insert(time);
            }
        }
        let prefix = format!("edit-{skill}-");
        if let Some(time) = name
            .strip_prefix(&prefix)
            .and_then(|name| name.strip_suffix(".json"))
            .and_then(parse_timestamp)
        {
            existing.insert(time);
        }
        if name.starts_with(".native-visual-") && name.ends_with(".json") {
            if let Some(bytes) = super::writes::existing(dir, name, MAX_METADATA)? {
                if let Ok(record) = serde_json::from_slice::<Value>(&bytes) {
                    if record["origin"]["skillName"] == skill {
                        if let Some(time) = record["timestamp"].as_u64() {
                            existing.insert(time);
                        }
                    }
                }
            }
        }
    }
    while existing.contains(&timestamp) {
        timestamp += 1;
    }
    Ok(timestamp)
}

fn final_group(
    dir: &Dir,
    project: &str,
    skill: &str,
    timestamp: u64,
    files: &[Value],
) -> Result<Value, Box<dyn Error>> {
    let mut available = Vec::new();
    for row in files {
        let name = row["name"]
            .as_str()
            .filter(|name| {
                !name.contains(['/', '\\', ':']) && visual_key(name) == Some((skill, timestamp))
            })
            .ok_or("图片成品登记文件无效")?;
        match open_file(dir, Path::new(name)) {
            Ok(_) => available.push(row.clone()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(json!({"projectId":project,"id":format!("visual:{skill}::{timestamp}"),"files":available}))
}
