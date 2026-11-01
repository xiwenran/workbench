#!/usr/bin/env python3
"""MiniMax 本人音色短试听：系统钥匙串保存密钥，仅调用克隆接口内试听。"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse
import uuid
import wave

SERVICE = "com.xili.minimax.voice"
ACCOUNT = "default"
SECURITY = "/usr/bin/security"
BASE = "https://api.minimax.cn/v1"
MODELS = [("speech-2.8-hd", 3.5), ("speech-2.8-turbo", 2.0)]
TEXT = "这是我的声音测试。今天，我想用自己的音色，讲一段新的内容。先把文案整理清楚，再交给 AI 生成配音，最后放进工作台制作视频。像 Codex、剪映，还有二零二六年这些词，要读得清楚，停顿自然，不用刻意模仿播音腔。"


def keychain_command(*extra):
    if sys.platform != "darwin":
        raise RuntimeError("当前密钥保存入口仅支持 macOS 系统钥匙串")
    return [SECURITY, "find-generic-password", "-s", SERVICE, "-a", ACCOUNT, *extra]


def keychain_present():
    result = subprocess.run(keychain_command(), capture_output=True, timeout=15)
    if result.returncode == 44:
        return False
    if result.returncode != 0:
        raise RuntimeError("钥匙串状态检查失败，退出码 " + str(result.returncode))
    return True


def read_keychain():
    # 密钥仅留在调用进程内，不打印、不写回执、不放入子进程参数。
    result = subprocess.run(keychain_command("-w"), capture_output=True, timeout=60)
    if result.returncode != 0:
        raise RuntimeError("无法取用 MiniMax 钥匙串记录；请先保存或在系统提示中授权")
    key = result.stdout.decode("utf-8").strip()
    if not key:
        raise RuntimeError("钥匙串记录为空，停止")
    return key


def store_keychain():
    if not sys.stdin.isatty():
        raise RuntimeError("请由本人在本机交互终端运行 --store-key，密钥不接受命令参数或文件")
    if keychain_present():
        print("该钥匙串记录已存在，保留原值；未覆盖。")
        return
    # security 的 -w 必须放在最后，让系统工具无回显询问密码；不使用 -A 或 -U。
    command = [SECURITY, "add-generic-password", "-s", SERVICE, "-a", ACCOUNT,
               "-l", "MiniMax 本人音色 API", "-w"]
    print("请在系统提示中输入 MiniMax API Key；输入不回显，不进入命令历史。", flush=True)
    if subprocess.run(command).returncode != 0:
        raise RuntimeError("钥匙串保存未成功，未改用明文文件")
    # 实际回读仅验证可取用，不输出密钥、长度或摘要。
    key = read_keychain()
    del key
    print("MiniMax 密钥已保存到系统钥匙串，且可取用；未执行云端调用。")


def make_plan(sample, text):
    source = Path(sample).expanduser().resolve()
    size = source.stat().st_size
    if not 0 < size <= 20 * 1024 * 1024:
        raise RuntimeError("参考录音须非空且不超过 20 MB")
    with wave.open(str(source), "rb") as audio:
        duration = audio.getnframes() / audio.getframerate()
    if not 10 <= duration <= 300:
        raise RuntimeError("当前入口需要 10 秒至 5 分钟的 WAV 参考录音")
    units = sum(2 if "\u3400" <= c <= "\u9fff" else 1 for c in text)
    cost = round(sum(units * rate / 10000 for _, rate in MODELS), 6)
    if not text.strip() or cost > 0.20:
        raise RuntimeError("试听文案为空或预计费用超过 0.20 元，停止")
    return {"sample": str(source), "sample_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
            "duration_seconds": duration, "text": text, "models": [m for m, _ in MODELS],
            "billable_units_per_preview": units, "estimated_preview_rmb": cost,
            "pricing_checked": "2026-11-01", "approved_budget_rmb": 0.20,
            "keychain_service": SERVICE, "keychain_account": ACCOUNT,
            "formal_tts_called": False, "automatic_retries": False}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError("收到重定向，停止；鉴权信息不会转发到新地址")


def preview(plan, output):
    out = Path(output).expanduser().resolve()
    if out.exists():
        raise RuntimeError("输出目录已存在；请先核对原回执，避免重复上传或扣费")
    key = read_keychain()
    opener = urllib.request.build_opener(NoRedirect())
    out.mkdir(parents=True)
    receipt = {"run_id": "xili_preview_" + uuid.uuid4().hex[:16], "plan": plan,
               "status": "ready", "results": []}

    def save():
        (out / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")

    def post(endpoint, body, content_type):
        receipt.update(status="request_inflight", inflight_endpoint=endpoint)
        save()
        req = urllib.request.Request(BASE + endpoint, data=body, method="POST",
            headers={"Authorization": "Bearer " + key, "Content-Type": content_type})
        started = time.monotonic()
        with opener.open(req, timeout=180) as response:
            result = json.load(response)
        if not isinstance(result, dict):
            raise RuntimeError("平台响应不是预期对象")
        code = (result.get("base_resp") or {}).get("status_code")
        if code != 0:
            raise RuntimeError("平台返回业务错误码 " + str(code))
        return result, round(time.monotonic() - started, 3)

    try:
        boundary = "----XiliPreview" + uuid.uuid4().hex
        audio = Path(plan["sample"]).read_bytes()
        if hashlib.sha256(audio).hexdigest() != plan["sample_sha256"]:
            raise RuntimeError("录音在计划后发生变化，停止")
        body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nvoice_clone\r\n"
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"reference.wav\"\r\n"
                "Content-Type: audio/wav\r\n\r\n").encode() + audio + f"\r\n--{boundary}--\r\n".encode()
        uploaded, seconds = post("/files/upload", body, "multipart/form-data; boundary=" + boundary)
        file_id = (uploaded.get("file") or {}).get("file_id")
        if not file_id:
            raise RuntimeError("上传响应缺少 file_id，停止")
        receipt.update(file_id=file_id, upload_seconds=seconds)
        for model, _ in MODELS:
            voice_id = receipt["run_id"] + ("_hd" if model.endswith("hd") else "_turbo")
            receipt["current_voice_id"] = voice_id
            payload = {"file_id": file_id, "voice_id": voice_id, "text": plan["text"],
                       "model": model, "need_noise_reduction": False,
                       "need_volume_normalization": False, "aigc_watermark": True}
            result, seconds = post("/voice_clone", json.dumps(payload).encode(), "application/json")
            entry = {"model": model, "voice_id": voice_id, "clone_preview_seconds": seconds,
                     "status": "clone_response_received", "formal_tts_called": False}
            receipt["results"].append(entry)
            receipt["status"] = "preview_download_pending"
            save()
            url = result.get("demo_audio")
            parsed = urlparse(url) if isinstance(url, str) else None
            if not parsed or parsed.scheme != "https" or not parsed.hostname or parsed.username:
                raise RuntimeError("平台没有返回有效的 HTTPS 试听地址")
            # 试听下载不携带 API 鉴权，签名地址不写入文件或输出。
            with opener.open(url, timeout=120) as response:
                content = response.read(20 * 1024 * 1024 + 1)
            if not content or len(content) > 20 * 1024 * 1024:
                raise RuntimeError("试听文件为空或超过 20 MB")
            path = out / (model + "-preview.mp3")
            with path.open("xb") as stream:
                stream.write(content)
            entry.update(status="downloaded", path=str(path), bytes=len(content),
                         sha256=hashlib.sha256(content).hexdigest())
            save()
            print("试听已保存：" + str(path), flush=True)
        receipt["status"] = "downloaded_pending_decode_and_listening"
        receipt.pop("inflight_endpoint", None)
        save()
    except BaseException as error:
        receipt["status"] = "stopped_do_not_retry_automatically"
        receipt["error_type"] = type(error).__name__
        if isinstance(error, urllib.error.HTTPError):
            receipt["http_status"] = error.code
        save()
        raise RuntimeError("本次操作已停止（" + type(error).__name__ + "），请核对回执；未自动重试") from None
    finally:
        del key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--store-key", action="store_true")
    modes.add_argument("--status", action="store_true")
    modes.add_argument("--run", action="store_true")
    parser.add_argument("--sample", help="本人或已授权的 WAV 参考录音")
    parser.add_argument("--out", help="本轮新建的输出目录")
    parser.add_argument("--text", default=TEXT)
    parser.add_argument("--approve-upload", action="store_true")
    args = parser.parse_args()
    if args.store_key:
        store_keychain()
    elif args.status:
        print(json.dumps({"service": SERVICE, "account": ACCOUNT,
                          "record_present": keychain_present(),
                          "secret_read": False, "api_called": False}, ensure_ascii=False))
    else:
        if not args.sample:
            parser.error("请指定 --sample 参考录音；默认仅输出计划")
        plan = make_plan(args.sample, args.text)
        if not args.run:
            print(json.dumps(plan, ensure_ascii=False, indent=2))
        elif not args.approve_upload or not args.out:
            parser.error("执行需要 --approve-upload 和 --out；请先确认样本、接收平台和费用")
        else:
            preview(plan, args.out)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, wave.Error, subprocess.TimeoutExpired) as error:
        print("未完成：" + str(error), file=sys.stderr)
        raise SystemExit(1)
