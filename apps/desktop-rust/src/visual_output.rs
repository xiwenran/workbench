use crate::{
    backend::Engine,
    conversations::is_thread_id,
    file_identity::{identify, open_read_only},
    workspace::{history, Workspace},
};
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine as _,
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
};

pub(crate) const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;

pub(crate) fn remember_settings(
    engine: &Engine,
    request: &str,
    settings: &Value,
) -> Result<(), String> {
    let path = settings_path(engine, request)?;
    match read_settings(&path) {
        Ok(old) if &old == settings => Ok(()),
        Ok(_) => Err("图片创作请求编号已用于其他设置".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            crate::workspace::write_json(&path, settings).map_err(|error| error.to_string())
        }
        Err(error) => Err(format!("图片设置无法保存：{error}")),
    }
}

fn settings_path(engine: &Engine, id: &str) -> Result<PathBuf, String> {
    if !is_thread_id(id) {
        return Err("图片创作请求编号无效".into());
    }
    crate::profile::safe_subdir(&engine.app_data, "visual-workflow-settings")
        .map(|root| root.join(format!("{id}.json")))
        .map_err(|error| error.to_string())
}

fn read_settings(path: &Path) -> io::Result<Value> {
    let file = open_read_only(path)?;
    if !file.metadata()?.is_file()
        || identify(&file)?.links != 1
        || file.metadata()?.len() > 2 * 1024 * 1024
    {
        return Err(io::Error::other("图片设置文件无效"));
    }
    serde_json::from_reader(file.take(2 * 1024 * 1024 + 1)).map_err(io::Error::other)
}

pub(crate) fn adopt_turn(
    engine: &Engine,
    workspace: &Workspace,
    link: &Value,
    cwd: &Value,
    turn: &Value,
) -> Result<Option<Value>, String> {
    if turn["status"] != "completed" || !link["historySource"]["visual"].is_object() {
        return Ok(None);
    }
    let items: Vec<_> = turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "imageGeneration" && item["status"] == "completed")
        .collect();
    if items.is_empty() {
        return Ok(None);
    }
    if link["cwd"] != *cwd {
        return Err("会话目录与生成成品的项目不匹配".into());
    }
    let thread = link["threadId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("图片会话编号无效")?;
    let project = link["projectId"].as_str().ok_or("图片创作项目缺失")?;
    let cwd = cwd.as_str().map(Path::new).ok_or("图片创作目录无效")?;
    let id = turn["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .ok_or("图片回合编号无效")?;
    let request = link["historySource"]["submissionId"]
        .as_str()
        .ok_or("图片创作请求编号缺失")?;
    let approved = &link["historySource"]["visual"];
    let settings = read_settings(&settings_path(engine, request)?)
        .map_err(|error| format!("原图片设置无法读回：{error}"))?;
    let digest = format!("{:x}", Sha256::digest(settings.to_string().as_bytes()));
    if approved["settingsDigest"] != digest || approved["skillName"] != settings["skillName"] {
        return Err("图片成品与原创作设置不匹配".into());
    }
    let output = history::save_generated(
        workspace,
        project,
        cwd,
        thread,
        id,
        &settings,
        &items,
        |item| load_image(&engine.codex_home, thread, item),
    )
    .map_err(|error| error.to_string())?;
    Ok(Some(output))
}

pub(crate) fn load_image(
    codex_home: &Path,
    thread: &str,
    item: &Value,
) -> Result<(Vec<u8>, &'static str), String> {
    let result = item["result"].as_str().filter(|value| !value.is_empty());
    let bytes = if let Some(result) = result {
        let encoded = result
            .strip_prefix("data:image/png;base64,")
            .or_else(|| result.strip_prefix("data:image/jpeg;base64,"))
            .or_else(|| result.strip_prefix("data:image/webp;base64,"))
            .unwrap_or(result);
        if encoded.len() as u64 > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
            return Err("生成图片过大".into());
        }
        if encoded.ends_with('=') {
            STANDARD.decode(encoded)
        } else {
            STANDARD_NO_PAD.decode(encoded)
        }
        .map_err(|_| "生成图片编码无效")?
    } else {
        read_generated_path(codex_home, thread, item)?
    };
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("生成图片大小无效".into());
    }
    let format = image::guess_format(&bytes).map_err(|_| "无法识别生成图片格式")?;
    let extension = match format {
        image::ImageFormat::Png => "png",
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::WebP => "webp",
        _ => return Err("生成图片格式不支持，请使用 PNG、JPEG 或 WebP".into()),
    };
    let (width, height) = image::ImageReader::with_format(Cursor::new(&bytes), format)
        .into_dimensions()
        .map_err(|_| "生成图片尺寸不可读取")?;
    crate::media::check_image_size(width, height)?;
    image::load_from_memory_with_format(&bytes, format).map_err(|_| "生成图片内容不完整")?;
    Ok((bytes, extension))
}

fn read_generated_path(codex_home: &Path, thread: &str, item: &Value) -> Result<Vec<u8>, String> {
    if !is_thread_id(thread) {
        return Err("生成图片会话身份无效".into());
    }
    let id = item["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .ok_or("原生图片编号无效")?;
    let stem: String = id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let output = codex_home.join("generated_images").join(thread);
    let name = match item["savedPath"].as_str() {
        Some(path) => {
            let path = Path::new(path);
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("原生图片文件名无效")?;
            if path.parent() != Some(output.as_path())
                || Path::new(name).file_stem().and_then(|stem| stem.to_str()) != Some(stem.as_str())
            {
                return Err("原生图片文件不属于本次工具调用".into());
            }
            name.to_owned()
        }
        None => format!("{stem}.png"),
    };
    let directory = Dir::open_ambient_dir(codex_home, ambient_authority())
        .and_then(|dir| dir.open_dir_nofollow("generated_images"))
        .and_then(|dir| dir.open_dir_nofollow(thread))
        .map_err(|_| "本次生成图片目录不可读取")?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = directory
        .open_with(&name, &options)
        .map_err(|_| "原生图片文件不可读取")?
        .into_std();
    let before = file.metadata().map_err(|_| "原生图片文件不可读取")?;
    if !before.is_file()
        || before.len() > MAX_IMAGE_BYTES
        || identify(&file).map_err(|_| "原生图片文件身份无效")?.links != 1
    {
        return Err("原生图片文件类型或大小无效".into());
    }
    let mut bytes = Vec::new();
    (&file)
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "原生图片文件不可读取")?;
    if bytes.len() as u64 != before.len()
        || file.metadata().and_then(|after| after.modified()).ok() != before.modified().ok()
    {
        return Err("原生图片文件在读取期间发生变化".into());
    }
    Ok(bytes)
}
