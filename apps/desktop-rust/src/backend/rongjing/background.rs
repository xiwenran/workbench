use super::{
    check_running, decode, unique_directory, verify_output_project, write_new, Backend, RunningJob,
    MAX_INPUT,
};
use crate::{
    codex::AppServer,
    conversations::{is_thread_id, sending},
    visual_output,
};
use image::ImageFormat;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Cursor,
    path::Path,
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
                .map(str::trim)
                .ok_or("背景描述参数无效")
        };
        let mut prompt=format!(
            "使用内置图片生成工具生成一张实拍背景照片，并返回原生图片结果。\n生成一张用于课件透视合成的实拍背景照片，画面比例 {aspect}。\n场景：{}。设备或主体：{}。环境：{}。\n装饰：{}。光线：{}。拍摄角度：{}。\n",
            get("target")?,get("device")?,get("scene")?,get("decor")?,get("light")?,get("angle")?
        );
        prompt.push_str(if green {
            "主体屏幕或纸张区域使用平整、纯净的绿色，完整露出四个角，方便之后替换课件图片。"
        } else {
            "主体显示区域保持干净，完整露出四个角，适合之后嵌入课件图片。"
        });
        prompt.push_str("\n真实自然的材质与空间光影，主体显示区域清晰。");
        let extra = get("extra")?;
        if !extra.is_empty() {
            prompt.push('\n');
            prompt.push_str(extra);
        }
        Ok(Self { count, prompt })
    }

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
            let output = match &directory {
                Some(path) => path,
                None => directory.insert(unique_directory(
                    &super::ensure_directory(project, "visuals")?,
                    "AI 背景",
                )?),
            };
            let filename = format!("{}.{}", index + 1, ext);
            let path = output.join(&filename);
            write_new(&path, &bytes)?;
            let relative = path
                .strip_prefix(project)
                .map_err(|_| "背景图不属于当前项目")?
                .to_string_lossy()
                .replace('\\', "/");
            let mut row = job.row.lock().map_err(|_| "背景任务状态不可用")?;
            row["results"].as_array_mut().ok_or("背景任务状态不可用")?.push(json!({
                "id":Uuid::new_v4(),"groupId":"ai-background","templateKey":"","artifactId":format!("rongjing::{id}:{index}"),
                "imagePath":relative,"kind":"image","sourceKey":"ai-background","sourceName":"AI 背景","publishRel":filename,
                "nativeThreadId":thread,"nativeTurnId":turn,
                "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)
            }));
            row["completed"] = json!(index + 1);
        }
        Ok(())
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
    let job=Job::load(&json!({"target":"教室场景","device":"希沃白板","scene":"小学教室",
        "decor":"","light":"自然光","angle":"","extra":"","greenscreen":true,"aspectRatio":"3:4","count":2})).unwrap();
    assert_eq!(job.count, 2);
    assert!(job.prompt.contains("画面比例 3:4") && job.prompt.contains("完整露出四个角"));
    assert_eq!(request_id("batch", 0), request_id("batch", 0));
    assert_ne!(request_id("batch", 0), request_id("batch", 1));
    let result = json!({"id":"expected","status":"completed","items":[{"type":"agentMessage","text":"结果"},
        {"type":"imageGeneration","status":"completed","id":"native-image"}]});
    assert_eq!(
        generated(&result, "expected").unwrap()["id"],
        "native-image"
    );
    assert!(generated(&result, "different").is_err());
}
