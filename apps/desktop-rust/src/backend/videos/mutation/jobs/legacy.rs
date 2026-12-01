use super::*;
use std::process::{Command, Stdio};
use std::time::Instant;

const COMPONENT: &str = "video/controlled-render.mjs";
const NODE: &str = if cfg!(windows) {
    "wechat-runtime/bin/node.exe"
} else {
    "wechat-runtime/bin/node"
};

pub(super) struct Inputs {
    pub(super) fingerprint: String,
    resources: PathBuf,
    root: PathBuf,
    project: String,
    video: String,
    revision: u64,
    script_digest: String,
}

impl Inputs {
    pub(super) fn load(
        resources: &Path,
        root: &Path,
        saved: &Value,
    ) -> Result<Self, Box<dyn Error>> {
        let target = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => "darwin-arm64",
            ("windows", "x86_64") => "win32-x64",
            _ => return Err("当前平台未提供视频组件".into()),
        };
        let manifest: Value = serde_json::from_reader(
            open_file(resources, "video/runtime-manifest.json")
                .map_err(|(_, message)| message)?
                .take(8 * 1024 * 1024),
        )?;
        if manifest["version"] != 1 || manifest["available"] != true || manifest["target"] != target
        {
            return Err("随包视频组件版本无效".into());
        }
        let pin = manifest["files"][COMPONENT]
            .as_str()
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or("当前安装尚未提供此视频模板的合成组件")?;
        let mut value = Self {
            fingerprint: String::new(),
            resources: resources.to_owned(),
            root: root.to_owned(),
            project: saved["projectId"]
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or("视频项目无效")?
                .to_owned(),
            video: saved["id"]
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or("视频编号无效")?
                .to_owned(),
            revision: saved["revision"].as_u64().ok_or("视频版本无效")?,
            script_digest: pin.to_owned(),
        };
        value.fingerprint = value.command("describe", None, &|| false)?;
        Ok(value)
    }

    pub(super) fn verify(&self, stopping: &impl Fn() -> bool) -> Result<(), Box<dyn Error>> {
        if self.command("describe", None, stopping)? != self.fingerprint {
            return Err("视频输入或随包资源发生变化".into());
        }
        Ok(())
    }

    pub(super) fn render(
        &self,
        job: &str,
        final_export: bool,
        stopping: &impl Fn() -> bool,
    ) -> Result<(), Box<dyn Error>> {
        let mode = if final_export { "final" } else { "preview" };
        if self.command(mode, Some(job), stopping)? != self.fingerprint {
            return Err("视频成品与确认版本不匹配".into());
        }
        Ok(())
    }

    fn command(
        &self,
        mode: &str,
        job: Option<&str>,
        stopping: &impl Fn() -> bool,
    ) -> Result<String, Box<dyn Error>> {
        if stopping() {
            return Err("视频任务已停止".into());
        }
        let mut script = open_file(&self.resources, COMPONENT).map_err(|(_, message)| message)?;
        let mut hash = Sha256::new();
        io::copy(&mut script, &mut hash)?;
        if format!("{:x}", hash.finalize()) != self.script_digest {
            return Err("随包视频组件校验失败".into());
        }
        open_file(&self.resources, NODE).map_err(|(_, message)| message)?;
        let mut result = tempfile::tempfile()?;
        let mut diagnostics = tempfile::tempfile()?;
        let working = tempfile::Builder::new()
            .prefix("workbench-video-render-")
            .tempdir()?;
        let mut command = Command::new(self.resources.join(NODE));
        command
            .env_clear()
            .env("HOME", working.path())
            .env("TMPDIR", working.path())
            .env("PYTHONNOUSERSITE", "1")
            .current_dir(&self.root)
            .arg(self.resources.join(COMPONENT))
            .args([mode])
            .arg(&self.resources)
            .arg(&self.root)
            .args([&self.project, &self.video, &self.revision.to_string()])
            .stdin(Stdio::null())
            .stdout(result.try_clone()?)
            .stderr(diagnostics.try_clone()?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
            command
                .env("TEMP", working.path())
                .env("TMP", working.path())
                .env("USERPROFILE", working.path());
            for key in ["SystemRoot", "WINDIR", "ProgramFiles"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
        if let Some(job) = job {
            command.args([job, self.fingerprint.as_str()]);
        }
        let mut child = command.spawn()?;
        let deadline = Instant::now() + Duration::from_secs(if job.is_some() { 3600 } else { 60 });
        let mut stop_after = None;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            let now = Instant::now();
            if (stopping() || now >= deadline) && stop_after.is_none() {
                if let Some(job) = job {
                    let _ = File::create_new(self.root.join("render").join(format!(".stop-{job}")));
                    stop_after = Some(now + Duration::from_secs(8));
                } else {
                    stop_after = Some(now);
                }
            }
            if stop_after.is_some_and(|until| now >= until) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("本地视频组件已停止".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        };
        if !status.success() {
            diagnostics.seek(SeekFrom::Start(0))?;
            let mut detail = String::new();
            diagnostics.take(1200).read_to_string(&mut detail).ok();
            return Err(if detail.trim().is_empty() {
                "本地视频组件未完成".to_owned()
            } else {
                detail
            }
            .into());
        }
        result.seek(SeekFrom::Start(0))?;
        let response: Value = serde_json::from_reader(result.take(2048))?;
        response["fingerprint"]
            .as_str()
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .map(str::to_owned)
            .ok_or_else(|| "本地视频组件没有返回有效回执".into())
    }
}
