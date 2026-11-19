use super::Layout;
use crate::backend::{
    products::{ambient, child, directory_current, ensure_dir, read_limited},
    publishing::private_new_file,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::Value;
use std::{
    fs::File,
    io::{ErrorKind, Write},
    path::Path,
};
use uuid::Uuid;

const LIMIT: u64 = 16 * 1024;

fn lock(dir: &Dir) -> Result<File, String> {
    let file = dir
        .open_with(
            ".tuyan-create.lock",
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .follow(FollowSymlinks::No),
        )
        .map_err(|_| "拼图模板锁无法读取")?
        .into_std();
    if !file.metadata().is_ok_and(|info| info.is_file())
        || !crate::file_identity::identify(&file).is_ok_and(|identity| identity.links == 1)
    {
        return Err("拼图模板锁格式无效".into());
    }
    file.try_lock()
        .map_err(|_| "另一个模板正在保存，请稍后重试")?;
    Ok(file)
}

fn valid_name(name: &str) -> Result<(), String> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|suffix| matches!(suffix.as_bytes(), [b'1'..=b'9']))
        });
    if name.trim().is_empty()
        || name != name.trim()
        || name.ends_with('.')
        || name.len() > 250
        || name.chars().count() > 100
        || name
            .chars()
            .any(|ch| ch.is_control() || "/\\:*?\"<>|".contains(ch))
        || reserved
    {
        return Err("拼图模板名称无效".into());
    }
    Ok(())
}

fn read(dir: &Dir, name: &str) -> Result<Value, String> {
    valid_name(name)?;
    let bytes = read_limited(dir, &format!("{name}.json"), LIMIT)?;
    let template: Value = serde_json::from_slice(&bytes).map_err(|_| "拼图模板格式无效")?;
    if template["name"] != name {
        return Err("拼图模板名称与登记不符".into());
    }
    Layout::load(&template)?;
    Ok(template)
}

pub(in super::super) fn list(root: &Path) -> Result<Vec<Value>, String> {
    let base = ambient(root)?;
    let Some(dir) = child(&base, "collages")? else {
        return Ok(Vec::new());
    };
    let path = root.join("collages");
    directory_current(&path, &dir)?;
    let mut names = Vec::new();
    for entry in dir.entries().map_err(|_| "拼图模板无法读取")? {
        let file = entry.map_err(|_| "拼图模板无法读取")?.file_name();
        if let Some(name) = file.to_str().and_then(|file| file.strip_suffix(".json")) {
            names.push(name.to_owned());
        }
    }
    names.sort();
    names.into_iter().map(|name| read(&dir, &name)).collect()
}

pub(in super::super) fn save(root: &Path, name: &str, template: &Value) -> Result<(), String> {
    valid_name(name)?;
    if template["name"] != name {
        return Err("拼图模板名称与登记不符".into());
    }
    Layout::load(template)?;
    let bytes = serde_json::to_vec_pretty(template).map_err(|_| "拼图模板格式无效")?;
    if bytes.len() as u64 > LIMIT {
        return Err("拼图模板记录过大".into());
    }
    let dir = ensure_dir(&ambient(root)?, "collages")?;
    let path = root.join("collages");
    directory_current(&path, &dir)?;
    let _lock = lock(&dir)?;
    let file = format!("{name}.json");
    match dir.symlink_metadata(&file) {
        Ok(_) => {
            read(&dir, name)?;
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err("原拼图模板无法核对".into()),
    }
    let mut pending = tempfile::Builder::new()
        .prefix(".collage-")
        .make_in(&path, private_new_file)
        .map_err(|_| "拼图模板暂存失败")?;
    pending
        .write_all(&bytes)
        .and_then(|_| pending.as_file().sync_all())
        .map_err(|_| "拼图模板保存失败")?;
    directory_current(&path, &dir)?;
    let pending = pending.into_temp_path();
    dir.rename(pending.file_name().ok_or("拼图模板暂存失败")?, &dir, file)
        .map_err(|_| "拼图模板保存失败".into())
}

pub(in super::super) fn trash(root: &Path, name: &str, input: &Value) -> Result<(), String> {
    if input["confirm"] != true || input["expectedKey"] != name {
        return Err("请确认要移入回收区的拼图模板".into());
    }
    let base = ambient(root)?;
    let dir = child(&base, "collages")?.ok_or("拼图模板不存在")?;
    let _lock = lock(&dir)?;
    read(&dir, name)?;
    let recycle = ensure_dir(&base, "trash")?;
    let id = Uuid::new_v4().simple().to_string();
    let target = ensure_dir(&recycle, &id)?;
    directory_current(&root.join("collages"), &dir)?;
    directory_current(&root.join("trash").join(id), &target)?;
    let file = format!("{name}.json");
    dir.rename(&file, &target, &file)
        .map_err(|_| "拼图模板未能移入回收区".into())
}

#[cfg(test)]
#[test]
fn rongjing_collage_templates_read_legacy_files_and_move_only_the_confirmed_name() {
    use serde_json::json;
    use std::fs;
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let folder = root.join("collages");
    fs::create_dir(&folder).unwrap();
    let mut template = json!({"name":"旧模板","layout":"grid","rows":2,"cols":1,"gap":4,"padding":0,
        "backgroundColor":"#fff","cellAspectRatio":0,"outputWidth":1200,"outputHeight":1600,"outputCount":1});
    fs::write(folder.join("旧模板.json"), template.to_string()).unwrap();
    assert_eq!(list(&root).unwrap(), vec![template.clone()]);
    template["gap"] = json!(16);
    save(&root, "旧模板", &template).unwrap();
    assert_eq!(list(&root).unwrap(), vec![template.clone()]);
    assert!(trash(
        &root,
        "旧模板",
        &json!({"confirm":true,"expectedKey":"另一个模板"})
    )
    .is_err());
    trash(
        &root,
        "旧模板",
        &json!({"confirm":true,"expectedKey":"旧模板"}),
    )
    .unwrap();
    assert!(list(&root).unwrap().is_empty());
    let recovered = fs::read_dir(root.join("trash"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(recovered.join("旧模板.json")).unwrap()).unwrap(),
        template
    );
}
