use super::{fail, UploadError};
use crate::backend::publishing::{private_new_file, system_command};
use serde_json::Value;
use std::{
    io::{Read, Write},
    path::Path,
    process::Stdio,
};
use tauri::Url;
use uuid::Uuid;

const MAX_RESPONSE: u64 = 8 * 1024 * 1024;

pub(super) enum Payload<'a> {
    Empty,
    Form(&'a [(String, String)]),
    Block(&'a [u8]),
}

pub(super) fn send(app: &Path, url: &Url, payload: Payload<'_>) -> Result<Value, UploadError> {
    let address = quoted(url.as_str())?;
    let mut config = format!("url = {address}\nuser-agent = \"pan.baidu.com\"\n");
    let mut spool = None;
    let method = match payload {
        Payload::Empty => "GET",
        Payload::Form(fields) => {
            let mut body = Url::parse("http://localhost/").map_err(|_| fail())?;
            body.query_pairs_mut().extend_pairs(fields);
            config.push_str(&format!(
                "header = \"Content-Type: application/x-www-form-urlencoded\"\ndata-binary = {}\n",
                quoted(body.query().ok_or_else(fail)?)?
            ));
            "POST"
        }
        Payload::Block(bytes) => {
            let boundary = format!("tuyan-{}", Uuid::new_v4());
            let mut output = tempfile::Builder::new()
                .prefix(".product-block-")
                .make_in(app, private_new_file)
                .map_err(|_| fail())?;
            write!(output,"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"part.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n").map_err(|_|fail())?;
            output.write_all(bytes).map_err(|_| fail())?;
            write!(output, "\r\n--{boundary}--\r\n").map_err(|_| fail())?;
            output.flush().map_err(|_| fail())?;
            let file = output.into_temp_path();
            let path = file.to_str().ok_or_else(fail)?;
            config.push_str(&format!("header = \"Content-Type: multipart/form-data; boundary={boundary}\"\ndata-binary = {}\n",quoted(&format!("@{path}"))?));
            spool = Some(file);
            "POST"
        }
    };
    let mut child = system_command(method, "120")
        .map_err(|_| fail())?
        .args(["--globoff", "--write-out", "\n%{http_code}"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| fail())?;
    let receive = (|| {
        child
            .stdin
            .take()
            .ok_or_else(fail)?
            .write_all(config.as_bytes())
            .map_err(|_| fail())?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or_else(fail)?
            .take(MAX_RESPONSE + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| fail())?;
        if bytes.len() as u64 > MAX_RESPONSE {
            return Err(fail());
        }
        Ok(bytes)
    })();
    if receive.is_err() {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|_| fail())?;
    drop(spool);
    let data = receive?;
    if !status.success() {
        return Err(format!("百度网盘请求执行失败（curl 退出码 {:?}），可稍后重试", status.code()));
    }
    let break_at = data
        .iter()
        .rposition(|byte| *byte == b'\n')
        .ok_or_else(fail)?;
    let code = std::str::from_utf8(&data[break_at + 1..])
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(fail)?;
    if !(200..300).contains(&code) {
        return Err(format!("百度网盘接口返回 HTTP {code}"));
    }
    let result: Value = serde_json::from_slice(&data[..break_at]).map_err(|_| fail())?;
    if !result.is_object() {
        return Err("百度网盘接口返回格式异常".into());
    }
    for key in ["errno", "error_code"] {
        if let Some(err_code) = result.get(key).filter(|c| *c != 0) {
            let msg = result.get("errmsg").or_else(|| result.get("error_msg")).and_then(Value::as_str).unwrap_or("");
            return Err(format!("百度网盘返回错误 {key}={err_code}{}", if msg.is_empty() { String::new() } else { format!("（{msg}）") }));
        }
    }
    Ok(result)
}

fn quoted(value: &str) -> Result<String, UploadError> {
    if value.chars().any(char::is_control) {
        return Err(fail());
    }
    serde_json::to_string(value).map_err(|_| fail())
}
