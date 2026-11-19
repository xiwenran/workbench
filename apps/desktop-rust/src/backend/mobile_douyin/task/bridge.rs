use super::{write_new, Runner};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    os::fd::{AsRawFd, RawFd},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Peer {
    child: Child,
    input: Option<ChildStdin>,
    output: crate::mobile_ui::Lines<ChildStdout>,
}

impl Peer {
    fn spawn(runner: &Runner, args: &[String], fds: &[RawFd], log: std::fs::File) -> Result<Self> {
        let mut command = Command::new(std::env::current_exe()?);
        command
            .args(args)
            .current_dir(&runner.root)
            .env_clear()
            .env("PATH", &runner.path)
            .env("WORKBENCH_MOBILE_ADB_EXE", &runner.adb)
            .envs(runner.home.as_ref().map(|value| ("HOME", value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(log);
        let fds = fds.to_vec();
        // The pre-exec window only changes flags on this helper's explicitly inherited descriptors.
        unsafe {
            command.pre_exec(move || {
                for fd in &fds {
                    if libc::fcntl(*fd, libc::F_SETFD, 0) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
        let mut child = command.spawn()?;
        let input = child.stdin.take().ok_or("原生手机助手缺少输入管道")?;
        let output = child.stdout.take().ok_or("原生手机助手缺少输出管道")?;
        let fd = input.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(Self {
            child,
            input: Some(input),
            output: crate::mobile_ui::Lines::new(output),
        })
    }

    fn send(
        &mut self,
        value: Value,
        deadline: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let writer = self.input.as_mut().ok_or("原生手机助手已关闭")?;
        let mut data = serde_json::to_vec(&value)?;
        data.push(b'\n');
        if data.len() > 24 * 1024 {
            return Err("手机回执请求超过上限".into());
        }
        let mut remaining = data.as_slice();
        while !remaining.is_empty() {
            active()?;
            let now = Instant::now();
            if now >= deadline {
                return Err("手机助手请求已过期".into());
            }
            match writer.write(remaining) {
                Ok(0) => return Err("手机助手输入管道已关闭".into()),
                Ok(sent) => remaining = &remaining[sent..],
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let slice = deadline.min(now + Duration::from_millis(250));
                    if let Err(error) =
                        crate::mobile_ui::wait(writer.as_raw_fd(), libc::POLLOUT, slice)
                    {
                        if error.kind() != io::ErrorKind::TimedOut {
                            return Err(error.into());
                        }
                    }
                }
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    fn next(&mut self, deadline: Instant, active: &impl Fn() -> Result<()>) -> Result<Value> {
        let line = self
            .output
            .next(Some(deadline), 8 * 1024 * 1024, active)?
            .ok_or("原生手机助手未回读当前结果")?;
        let data: Value = serde_json::from_slice(&line)?;
        if let Some(error) = data["error"].as_str() {
            return Err(error.to_owned().into());
        }
        Ok(data)
    }

    fn ready(&mut self, time: u64, active: &impl Fn() -> Result<()>) -> Result<()> {
        if self.next(Instant::now() + Duration::from_secs(time), active)?["ready"] != true {
            return Err("原生手机助手握手失败".into());
        }
        Ok(())
    }

    fn stop(&mut self, timeout: u64) {
        drop(self.input.take());
        let deadline = Instant::now() + Duration::from_secs(timeout);
        while self.child.try_wait().is_ok_and(|status| status.is_none())
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(35));
        }
    }
}

pub(super) struct Phone {
    reader: Peer,
    control: Peer,
    cancel: Option<io::PipeWriter>,
    next_request: u32,
    sequence: u32,
    instance: String,
    pub(super) path: PathBuf,
    evidence: Dir,
}

pub(super) struct Screen {
    pub(super) shot: String,
    pub(super) nodes: Vec<Value>,
}

impl Phone {
    pub(super) fn open(
        runner: &Runner,
        serial: &str,
        parent: &Dir,
        parent_path: &Path,
        run: &str,
        active: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        let leaf = format!("{run}.evidence");
        let evidence = super::ensure_dir(parent, &leaf)?;
        let path = parent_path.join(&leaf);
        super::directory_current(&path, &evidence)?;
        let instance = uuid::Uuid::new_v4().simple().to_string()[..8].to_owned();
        let opened = evidence.try_clone()?.into_std_file();
        let anchored = parent.try_clone()?.into_std_file();
        let (cancel_input, cancel) = io::pipe()?;
        let fd = opened.as_raw_fd();
        let parent_fd = anchored.as_raw_fd();
        let signal_fd = cancel_input.as_raw_fd();
        let log = |name: &str| -> Result<std::fs::File> {
            use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
            use cap_std::fs::OpenOptionsExt;
            Ok(evidence
                .open_with(
                    format!("{instance}-{name}.log"),
                    cap_std::fs::OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .mode(0o600)
                        .follow(FollowSymlinks::No),
                )?
                .into_std())
        };
        let mut control = Peer::spawn(
            runner,
            &[
                "--mobile-control".into(),
                fd.to_string(),
                parent_fd.to_string(),
                signal_fd.to_string(),
                serial.into(),
                instance.clone(),
                leaf,
            ],
            &[fd, parent_fd, signal_fd],
            log("control")?,
        )?;
        drop(cancel_input);
        let ready = (|| -> Result<Peer> {
            control.ready(38, active)?;
            let mut reader = Peer::spawn(
                runner,
                &[
                    "--mobile-ui-reader".into(),
                    fd.to_string(),
                    serial.into(),
                    instance.clone(),
                ],
                &[fd],
                log("reader-control")?,
            )?;
            if let Err(error) = reader.ready(25, active) {
                reader.stop(2);
                return Err(error);
            }
            Ok(reader)
        })();
        match ready {
            Ok(reader) => Ok(Self {
                reader,
                control,
                cancel: Some(cancel),
                next_request: 0,
                sequence: 0,
                instance,
                path,
                evidence,
            }),
            Err(error) => {
                drop(cancel);
                control.stop(3);
                Err(error)
            }
        }
    }

    pub(super) fn action(
        &mut self,
        action: Value,
        timeout: u64,
        active: &impl Fn() -> Result<()>,
        callback: impl FnMut(&mut Self, &str, Instant) -> Result<Value>,
    ) -> Result<Value> {
        self.action_until(
            action,
            Instant::now() + Duration::from_secs(timeout),
            active,
            callback,
        )
    }

    fn action_until(
        &mut self,
        action: Value,
        local: Instant,
        active: &impl Fn() -> Result<()>,
        mut callback: impl FnMut(&mut Self, &str, Instant) -> Result<Value>,
    ) -> Result<Value> {
        let remaining = local.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("手机动作已超过时限".into());
        }
        let expires = crate::mobile_control::monotonic_ns()? + remaining.as_nanos() as u64;
        self.next_request = self
            .next_request
            .checked_add(1)
            .ok_or("手机动作编号超出上限")?;
        let id = self.next_request;
        self.control.send(
            json!({"id":id,"action":action,"expires_at_ns":expires}),
            local,
            active,
        )?;
        let mut callback_id = 0u32;
        loop {
            active()?;
            let data = self.control.next(local, active)?;
            if data["id"] != id {
                return Err("手机动作回执与本次请求不符".into());
            }
            if let Some(kind) = data["callback"].as_str() {
                callback_id += 1;
                if data["callback_id"] != callback_id {
                    return Err("手机动作状态回执不匹配".into());
                }
                let value = callback(self, kind, local)?;
                if Instant::now() >= local {
                    return Err("手机动作已超过时限".into());
                }
                self.control.send(
                    json!({"id":id,"callback_id":callback_id,"value":value}),
                    local,
                    active,
                )?;
            } else {
                if data["ok"] != true {
                    return Err("手机动作结果待核对".into());
                }
                return Ok(data["value"].clone());
            }
        }
    }

    fn query(
        &mut self,
        kind: &str,
        id: &str,
        limit: u64,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<Value> {
        active()?;
        let base = Instant::now();
        let deadline = until.min(base + Duration::from_secs(limit));
        let remaining = deadline.saturating_duration_since(base);
        if remaining.is_zero() {
            return Err("本次手机证据请求已过期".into());
        }
        let expires = crate::mobile_control::monotonic_ns()? + remaining.as_nanos() as u64;
        self.reader.send(
            json!({"kind":kind,"id":id,"expires_at_ns":expires}),
            deadline,
            active,
        )?;
        let data = self.reader.next(deadline, active)?;
        if data["id"] != id || Instant::now() >= deadline {
            return Err("手机证据与本次请求不符".into());
        }
        Ok(data)
    }

    pub(super) fn foreground(
        &mut self,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let id = format!("{}-window", self.instance);
        if self.query("foreground", &id, 8, until, active)?["ok"] != true {
            return Err("手机前台回执无效".into());
        }
        Ok(())
    }

    pub(super) fn activity(
        &mut self,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<Option<String>> {
        let id = format!("{}-activity", self.instance);
        Ok(self.query("activity", &id, 8, until, active)?["activity"]
            .as_str()
            .map(str::to_owned))
    }

    pub(super) fn capture(
        &mut self,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<String> {
        let sequence = self.sequence.checked_add(1).ok_or("手机截图编号超出上限")?;
        let id = format!("{}-{sequence:04}", self.instance);
        let name = format!("{id}.png");
        if self.query("capture", &id, 20, until, active)?["shot"] != name {
            return Err("当前手机截图回执不符".into());
        }
        self.sequence = sequence;
        Ok(name)
    }

    pub(super) fn screen(
        &mut self,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<Screen> {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let shot = self.capture(until, active)?;
        let id = shot.strip_suffix(".png").ok_or("手机截图名称无效")?;
        let data = self.query("dump", id, 8, until, active)?;
        let xml = STANDARD.decode(data["xml"].as_str().ok_or("缺少手机界面原始证据")?)?;
        let nodes = data["nodes"]
            .as_array()
            .filter(|nodes| !nodes.is_empty())
            .ok_or("手机当前窗口缺少可读内容")?
            .clone();
        write_new(&self.evidence, &format!("{id}.xml"), &xml)?;
        write_new(
            &self.evidence,
            &format!("{id}.ax.json"),
            &serde_json::to_vec_pretty(&nodes)?,
        )?;
        Ok(Screen { shot, nodes })
    }

    pub(super) fn tap(
        &mut self,
        x: u16,
        y: u16,
        until: Instant,
        active: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.foreground(until, active)?;
        let deadline = until.min(Instant::now() + Duration::from_secs(8));
        self.action_until(
            json!({"kind":"tap","x":x,"y":y}),
            deadline,
            active,
            |_, _, _| Err("当前点击不接受回调".into()),
        )?;
        thread::sleep(Duration::from_millis(300));
        Ok(())
    }
}

impl Drop for Phone {
    fn drop(&mut self) {
        self.reader.stop(3);
        self.control.stop(3);
        drop(self.cancel.take());
        self.control.stop(2);
    }
}
