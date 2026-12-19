use super::{
    check_running, decode, export_dir_id, export_directory_is_current, export_file_stamp,
    open_export_source, publish_export_stage, verify_output_project, Backend, ExportImageProof,
    RunningJob, MAX_INPUT,
};
use crate::{
    codex::AppServer,
    conversations::{is_thread_id, sending},
    visual_output,
    workspace::write_record_checked,
};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use image::ImageFormat;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub(super) struct Job {
    pub(super) count: usize,
    prompt: String,
}

impl Job {
    pub(super) fn load(input: &Value) -> Result<Self, String> {
        if input.get("outputDirectory").is_some() {
            return Err("先在项目内生成，再用「保存成品」选择目标目录".into());
        }
        let count = input["count"]
            .as_u64()
            .filter(|n| (1..=8).contains(n))
            .ok_or("生成张数须为 1 至 8")? as usize;
        let prompt = format!(
            "使用内置图片生成工具生成一张实拍背景照片，并返回原生图片结果。\n{}",
            description(input, true)?
        );
        Ok(Self { count, prompt })
    }
}

fn description(input: &Value, trim_fields: bool) -> Result<String, String> {
    let aspect = input["aspectRatio"]
        .as_str()
        .filter(|value| matches!(*value, "1:1" | "16:9" | "9:16" | "4:3" | "3:4"))
        .ok_or("请选择有效的背景比例")?;
    let green = input["greenscreen"]
        .as_bool()
        .ok_or("请选择背景的屏幕方式")?;
    let get = |key: &str| {
        input[key]
            .as_str()
            .filter(|text| text.encode_utf16().count() <= 10_000)
            .map(|text| if trim_fields { text.trim() } else { text })
            .ok_or("背景描述参数无效")
    };
    let target = get("target")?;
    let device = get("device")?;
    let mut prompt=format!(
            "生成一张用于课件透视合成的实拍背景照片，画面比例 {aspect}。\n场景：{}。设备或主体：{}。环境：{}。\n装饰：{}。光线：{}。拍摄角度：{}。\n",
            target,device,get("scene")?,get("decor")?,get("light")?,get("angle")?
        );
    let is_paper = target == "文档纸张" || device.contains('纸');
    if is_paper {
        prompt.push_str(
            "单张平放空白纯白 A4 打印纸，纸面占画幅 85%–92%，完整露出四个角与四条边，四周保留窄边真实桌面。\n\
             手机原相机室内略暗自然光随手拍质感，低饱和真实光影，无手指、无活页线圈、无绿幕、无文字网格、无刻意摆笔与杂物，不使用不自然的木板纹。\n",
        );
    } else {
        prompt.push_str(
            "手机原相机室内弱光直拍颗粒质感，拒绝商业棚拍打光；近景实拍构图，横向屏幕宽度占整图 85%–95%，位置居中偏上，四边黑色屏幕外框完整闭合留出墙面边距（笔记本自然露出下半截真实键盘，小摆件仅放在屏幕外框之外、后方虚化或转轴下沿，不遮挡内屏四角），确保手机竖屏阅读正文清晰。\n",
        );
        prompt.push_str(if green {
            "主体屏幕或纸张区域使用平整、纯净的绿色，完整露出四个角，方便之后替换课件图片。"
        } else {
            "主体屏幕处于开机点亮状态，显示平整纯净的浅灰白空白发光画面（无文字、无图标、无状态栏、无绿幕），完整露出四个角且与黑色外框分界清晰，适合之后自动识角与嵌入课件图片。"
        });
    }
    prompt.push_str("\n真实自然的材质与空间光影，主体显示区域清晰。");
    let extra = get("extra")?.trim();
    if !extra.is_empty() {
        prompt.push('\n');
        prompt.push_str(extra);
    }
    Ok(prompt)
}

#[cfg(target_os = "macos")]
pub(in crate::backend) fn notes_prompt(
    provided: serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let mut defaults = json!({"target":"桌面显示器","device":"普通黑框台式显示器或日常办公笔记本电脑","scene":"普通教师工位或家里书桌暗调素墙近景",
        "greenscreen":false,"decor":"不遮挡屏幕四角的安全位置点缀日常小摆件（如后方虚化绿萝水杯、边框角落极小贴纸、转轴前迷你盲盒小手办或桌沿纸盒）","light":"室内柔和偏暗自然弱光或顶灯，屏幕通透清晰",
        "angle":"保留自然实拍角度变化（10°–20°轻侧拍、微俯近拍或轻偏角轮换），横向16:9屏幕居中偏上、四边黑框完整露出四角","extra":"","aspectRatio":"3:4"});
    defaults
        .as_object_mut()
        .ok_or("背景提示词参数无法读取")?
        .extend(provided);
    for field in ["target", "device", "scene", "decor", "light", "angle"] {
        if !defaults[field].as_str().is_some_and(|text| {
            !text.trim().is_empty()
                && text.encode_utf16().count() <= 1500
                && !text.chars().any(char::is_control)
        }) {
            return Err("背景提示词描述无效".into());
        }
    }
    if !defaults["extra"]
        .as_str()
        .is_some_and(|text| text.encode_utf16().count() <= 1500)
    {
        return Err("背景补充要求无效".into());
    }
    Ok(json!({"prompt":description(&defaults, false)?}))
}

impl Job {
    pub(super) fn run(
        self,
        backend: &Backend,
        job: &RunningJob,
        project: &Path,
        identity: (u64, u64),
        id: &str,
    ) -> Result<(), String> {
        let mut directory = None;
        for index in 0..self.count {
            let request = request_id(id, index);
            let (server, thread, turn, events) = {
                let _guard = backend
                    .native_mutation
                    .lock()
                    .map_err(|_| "原生会话当前不可用")?;
                check_running(backend, job)?;
                verify_output_project(backend, job, project, identity)?;
                let opened = sending::open_project_workflow(
                    &backend.engine,
                    project,
                    &job.project,
                    &request,
                    &json!({"rongjingBackground":{"jobId":id,"index":index}}),
                )?;
                let thread = opened["thread"]["id"]
                    .as_str()
                    .filter(|id| is_thread_id(id))
                    .ok_or("原生引擎未返回本次背景会话")?
                    .to_owned();
                let server = backend.engine.server()?;
                if opened["link"]["rustConnection"] != server.connection_nonce() {
                    return Err("背景出图引擎连接已变化".into());
                }
                check_running(backend, job)?;
                verify_output_project(backend, job, project, identity)?;
                let events = server.subscribe();
                let reply = sending::workflow_turn(
                    &backend.engine,
                    &thread,
                    &json!({"text":self.prompt,"submissionId":request}),
                    &server,
                    &backend.closing,
                )?;
                let turn = reply["turnId"]
                    .as_str()
                    .filter(|id| is_thread_id(id))
                    .ok_or("背景出图回合编号无效")?
                    .to_owned();
                (server, thread, turn, events)
            };
            let result = wait_completed(backend, job, &server, &thread, &turn, events)?;
            check_running(backend, job)?;
            let item = generated(&result, &turn)?;
            let (bytes, ext) =
                visual_output::load_image(&backend.engine.codex_home, &thread, item)?;
            let (bytes, ext) = as_background(bytes, ext)?;
            check_running(backend, job)?;
            verify_output_project(backend, job, project, identity)?;
            if directory.is_none() {
                directory = Some(BackgroundOutput::open(project, identity)?);
            }
            let output = directory.as_mut().ok_or("背景成品目录不可读取")?;
            let filename = format!("{}.{}", index + 1, ext);
            let proof = output.save(&filename, &bytes, || {
                check_running(backend, job)?;
                verify_output_project(backend, job, project, identity)
            })?;
            let path = output.path.join(&filename);
            let relative = path
                .strip_prefix(project)
                .map_err(|_| "背景图不属于当前项目")?
                .to_string_lossy()
                .replace('\\', "/");
            let mut row = job.row.lock().map_err(|_| "背景任务状态不可用")?;
            row["results"].as_array_mut().ok_or("背景任务状态不可用")?.push(json!({
                "id":Uuid::new_v4(),"groupId":"ai-background","templateKey":"","artifactId":format!("rongjing::{id}:{index}"),
                "imagePath":relative,"kind":"image","sourceKey":"ai-background","sourceName":"AI 背景","publishRel":filename,
                "nativeThreadId":thread,"nativeTurnId":turn,"sourceProof":proof,
                "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)
            }));
            row["completed"] = json!(index + 1);
        }
        Ok(())
    }
}

struct BackgroundOutput {
    path: PathBuf,
    parent: Dir,
    final_name: String,
    directory: Dir,
    identity: crate::file_identity::Identity,
    published: bool,
}

impl BackgroundOutput {
    fn open(project: &Path, owner: (u64, u64)) -> Result<Self, String> {
        let root = Dir::open_ambient_dir(project, ambient_authority())
            .map_err(|_| "原项目目录不可读取")?;
        let root_id = export_dir_id(&root)?;
        if (root_id.device, root_id.inode) != owner
            || !export_directory_is_current(project, &root_id)
        {
            return Err("背景任务所属项目已变化".into());
        }
        match root.create_dir("visuals") {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err("项目成品目录无法建立".into()),
        }
        let visuals = root
            .open_dir_nofollow("visuals")
            .map_err(|_| "项目成品目录不可读取")?;
        let destination = project.join("visuals");
        if !export_directory_is_current(&destination, &export_dir_id(&visuals)?) {
            return Err("项目成品目录已变化".into());
        }
        let name = format!(".ai-background-{}", Uuid::new_v4().simple());
        let mut private = cap_std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            private.mode(0o700);
        }
        visuals
            .create_dir_with(&name, &private)
            .map_err(|_| "背景成品暂存目录无法建立")?;
        let directory = visuals
            .open_dir_nofollow(&name)
            .map_err(|_| "背景成品目录不可读取")?;
        let identity = export_dir_id(&directory)?;
        Ok(Self {
            path: destination.join(name),
            parent: visuals,
            final_name: format!("AI 背景-{}", Uuid::new_v4().simple()),
            directory,
            identity,
            published: false,
        })
    }

    fn save(
        &mut self,
        name: &str,
        bytes: &[u8],
        current: impl Fn() -> Result<(), String>,
    ) -> Result<ExportImageProof, String> {
        let ready = || {
            current()?;
            if !export_directory_is_current(&self.path, &self.identity) {
                return Err("背景成品目录已变化".to_owned());
            }
            Ok(())
        };
        ready()?;
        write_record_checked(&self.directory, name, bytes, None, || {
            ready().map_err(io::Error::other)
        })
        .map_err(|error| format!("背景成品未确认保存：{error}"))?;
        let mut file =
            open_export_source(&self.directory, Path::new(name)).map_err(|_| "背景图回读失败")?;
        let stamp = export_file_stamp(&file)?;
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        let observed = super::super::document_export::copy_with_digest(
            (&mut file).take(MAX_INPUT as u64 + 1),
            io::sink(),
        )
        .map_err(|_| "背景图回读失败")?;
        if observed != (bytes.len() as u64, digest) || export_file_stamp(&file)? != stamp {
            return Err("背景成品写入后内容已变化".into());
        }
        ready()?;
        if !self.published {
            let stage = self
                .path
                .file_name()
                .and_then(|part| part.to_str())
                .ok_or("背景暂存目录无效")?;
            let final_path = self.path.with_file_name(&self.final_name);
            publish_export_stage(&self.parent, stage, &self.final_name, &self.identity)?;
            self.path = final_path;
            self.published = true;
            current()?;
            if !export_directory_is_current(&self.path, &self.identity) {
                return Err("背景成品目录移交结果未确认".into());
            }
        }
        Ok(ExportImageProof { stamp, digest })
    }
}

fn request_id(job: &str, index: usize) -> String {
    let mut hash = Sha256::new();
    hash.update(b"rongjing-background-v1");
    hash.update(job.as_bytes());
    hash.update([index as u8]);
    let mut bytes: [u8; 16] = hash.finalize()[..16]
        .try_into()
        .expect("UUID uses 16 digest bytes");
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

fn wait_completed(
    backend: &Backend,
    job: &RunningJob,
    server: &AppServer,
    thread_id: &str,
    turn: &str,
    mut events: tokio::sync::broadcast::Receiver<Value>,
) -> Result<Value, String> {
    let end = Instant::now() + Duration::from_secs(180);
    loop {
        let active = check_running(backend, job);
        let mut permission_request = false;
        for _ in 0..64 {
            match events.try_recv() {
                Ok(event)
                    if event["requestId"].is_string()
                        && event["params"]["threadId"] == thread_id
                        && (event["params"]["turnId"].is_null()
                            || event["params"]["turnId"] == turn) =>
                {
                    permission_request = true;
                    break;
                }
                Ok(_) | Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        if active.is_err() || permission_request || Instant::now() >= end {
            let _guard = backend
                .native_mutation
                .lock()
                .map_err(|_| "原生会话当前不可用")?;
            if server.connected()
                && server
                    .owned_turn(thread_id)
                    .is_some_and(|owned| owned.id == turn)
            {
                sending::interrupt(&backend.engine, thread_id, &json!({"expectedTurnId":turn}))?;
            }
            active?;
            return Err(if permission_request {
                "原生背景出图请求额外权限，已停止"
            } else {
                "原生背景出图超时"
            }
            .into());
        }
        if !server.connected() {
            return Err("内置 Codex 已断开，背景结果待核对".into());
        }
        match server.owned_turn(thread_id) {
            Some(owned) if owned.id == turn => thread::sleep(Duration::from_millis(150)),
            Some(_) => return Err("原生背景回合已变化".into()),
            None => {
                let history=server.request("thread/turns/list",json!({"threadId":thread_id,"limit":1,"sortDirection":"desc","itemsView":"full"}))?;
                let entry = history["data"]
                    .as_array()
                    .and_then(|rows| rows.iter().find(|row| row["id"] == turn))
                    .ok_or("无法回读本次背景出图回合")?;
                return Ok(entry.clone());
            }
        }
    }
}

fn generated<'a>(turn: &'a Value, id: &str) -> Result<&'a Value, String> {
    if turn["id"] != id || turn["status"] != "completed" {
        return Err("原生背景出图回合未完成".into());
    }
    turn["items"]
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .find(|item| item["type"] == "imageGeneration" && item["status"] == "completed")
        })
        .ok_or_else(|| "当前内置 Codex 未返回原生图片，本次背景图未生成".into())
}

fn as_background(bytes: Vec<u8>, ext: &'static str) -> Result<(Vec<u8>, &'static str), String> {
    if bytes.len() > MAX_INPUT {
        return Err("生成的背景图超过 20 MB".into());
    }
    if ext == "webp" {
        let mut png = Cursor::new(Vec::new());
        decode(&bytes)?
            .write_to(&mut png, ImageFormat::Png)
            .map_err(|_| "无法转换背景图")?;
        if png.get_ref().len() > MAX_INPUT {
            return Err("转换后的背景图超过 20 MB".into());
        }
        Ok((png.into_inner(), "png"))
    } else {
        Ok((bytes, ext))
    }
}

#[cfg(test)]
#[test]
fn rongjing_background_accepts_only_the_completed_native_image_from_this_turn() {
    let job=Job::load(&json!({"target":"桌面显示器","device":"台式显示器","scene":"教师办公桌",
        "decor":"","light":"偏暗氛围","angle":"正面平视","extra":"","greenscreen":true,"aspectRatio":"3:4","count":2})).unwrap();
    assert_eq!(job.count, 2);
    assert!(job.prompt.contains("画面比例 3:4") && job.prompt.contains("85%–95%") && job.prompt.contains("完整露出四个角"));
    assert_eq!(request_id("batch", 0), request_id("batch", 0));
    assert_ne!(request_id("batch", 0), request_id("batch", 1));
    let result = json!({"id":"expected","status":"completed","items":[{"type":"agentMessage","text":"结果"},
        {"type":"imageGeneration","status":"completed","id":"native-image"}]});
    assert_eq!(
        generated(&result, "expected").unwrap()["id"],
        "native-image"
    );
    assert!(generated(&result, "different").is_err());
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let dir = Dir::open_ambient_dir(&root, ambient_authority()).unwrap();
    let identity = export_dir_id(&dir).unwrap();
    let mut output = BackgroundOutput::open(&root, (identity.device, identity.inode)).unwrap();
    let mut png = Cursor::new(Vec::new());
    image::RgbImage::from_pixel(12, 12, image::Rgb([10, 20, 30]))
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    let mut collision = BackgroundOutput::open(&root, (identity.device, identity.inode)).unwrap();
    let occupied = root.join("visuals").join(&collision.final_name);
    std::fs::create_dir(&occupied).unwrap();
    std::fs::write(occupied.join("original.txt"), b"kept").unwrap();
    assert!(collision.save("1.png", png.get_ref(), || Ok(())).is_err());
    assert!(!occupied.join("1.png").exists());
    assert_eq!(
        std::fs::read(occupied.join("original.txt")).unwrap(),
        b"kept"
    );
    let proof = output.save("1.png", png.get_ref(), || Ok(())).unwrap();
    assert_eq!(
        proof.digest,
        <[u8; 32]>::from(Sha256::digest(png.get_ref()))
    );
    assert!(output.save("1.png", png.get_ref(), || Ok(())).is_err());
    let replaced = root.join("new-visuals");
    std::fs::rename(root.join("visuals"), &replaced).unwrap();
    std::fs::create_dir(root.join("visuals")).unwrap();
    assert!(output.save("2.png", png.get_ref(), || Ok(())).is_err());
    assert_eq!(std::fs::read_dir(root.join("visuals")).unwrap().count(), 0);
}
