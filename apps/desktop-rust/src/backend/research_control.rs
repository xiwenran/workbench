use std::{
    io::{self, Write},
    process::{Child, ChildStdout, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;

pub(super) struct Control {
    stopping: AtomicBool,
    child: Mutex<Option<Child>>,
    done: watch::Sender<bool>,
}

impl Default for Control {
    fn default() -> Self {
        Self {
            stopping: AtomicBool::new(false),
            child: Mutex::new(None),
            done: watch::channel(false).0,
        }
    }
}

impl Control {
    pub(super) fn stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    pub(super) fn stop(&self) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        if let Some(child) = self
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_mut()
        {
            if terminate(child).is_err() {
                return Err("未能停止当前研究进程，请稍后核对状态".into());
            }
        }
        Ok(())
    }

    pub(super) fn finish(&self) {
        let child = self
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(mut child) = child {
            let _ = terminate(&mut child);
            let _ = child.wait();
        }
        self.done.send_replace(true);
    }

    pub(super) async fn wait_until_done(&self) {
        let mut updates = self.done.subscribe();
        let _ = updates.wait_for(|done| *done).await;
    }

    pub(super) fn execute<T>(
        &self,
        command: Command,
        input: &[u8],
        consume: impl FnOnce(ChildStdout) -> Result<(T, bool), String>,
    ) -> Result<(T, ExitStatus), String> {
        self.execute_until(command, input, None, consume)
    }

    pub(super) fn execute_until<T>(
        &self,
        mut command: Command,
        input: &[u8],
        deadline: Option<Instant>,
        consume: impl FnOnce(ChildStdout) -> Result<(T, bool), String>,
    ) -> Result<(T, ExitStatus), String> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let (stdin, stdout) = {
            let mut slot = self.child.lock().map_err(|_| "研究程序状态不可用")?;
            if self.stopping() {
                return Err("任务已停止".into());
            }
            if deadline.is_some_and(|end| Instant::now() >= end) {
                return Err("研究任务已超时".into());
            }
            if slot.is_some() {
                return Err("上一条研究请求尚未结束".into());
            }
            let mut child = command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| "系统研究读取程序无法启动")?;
            let pipes = (child.stdin.take(), child.stdout.take());
            *slot = Some(child);
            pipes
        };
        let terminate_early = AtomicBool::new(false);
        thread::scope(|scope| {
            let monitor = scope.spawn(|| self.wait_child(&terminate_early, deadline));
            let result = (|| {
                stdin
                    .ok_or("研究请求无法提交")?
                    .write_all(input)
                    .map_err(|_| "研究请求无法提交")?;
                consume(stdout.ok_or("研究响应无法读取")?)
            })();
            terminate_early.store(
                result.as_ref().map_or(true, |(_, early)| *early),
                Ordering::Release,
            );
            let status = monitor.join().map_err(|_| "研究程序退出未确认")??;
            if self.stopping() {
                return Err("任务已停止".into());
            }
            result.map(|(value, _)| (value, status))
        })
    }

    fn wait_child(
        &self,
        terminate_early: &AtomicBool,
        deadline: Option<Instant>,
    ) -> Result<ExitStatus, String> {
        loop {
            {
                let mut slot = self.child.lock().map_err(|_| "研究程序状态不可用")?;
                let child = slot.as_mut().ok_or("研究程序退出未确认")?;
                let timed_out = deadline.is_some_and(|end| Instant::now() >= end);
                if timed_out || terminate_early.load(Ordering::Acquire) || self.stopping() {
                    terminate(child).map_err(|error| format!("研究进程未能终止：{error}"))?;
                }
                if let Some(status) =
                    reap(child).map_err(|error| format!("研究程序退出未确认：{error}"))?
                {
                    slot.take();
                    return if timed_out {
                        Err("研究任务已超时".into())
                    } else {
                        Ok(status)
                    };
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(unix)]
fn terminate(child: &mut Child) -> io::Result<()> {
    let group = child.id() as libc::pid_t;
    if unsafe { libc::killpg(group, libc::SIGKILL) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // Darwin can return EPERM when the only remaining processes are zombies.
    if error.raw_os_error() == Some(libc::ESRCH)
        || (cfg!(target_os = "macos")
            && error.raw_os_error() == Some(libc::EPERM)
            && leader_exited(child)?)
    {
        Ok(())
    } else {
        Err(error)
    }
}

#[cfg(unix)]
fn leader_exited(child: &Child) -> io::Result<bool> {
    let mut event = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
    let flags = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
    if unsafe { libc::waitid(libc::P_PID, child.id(), &mut event, flags) } != 0 {
        let error = io::Error::last_os_error();
        return if error.kind() == io::ErrorKind::Interrupted {
            Ok(false)
        } else {
            Err(error)
        };
    }
    Ok(unsafe { event.si_pid() } != 0)
}

#[cfg(unix)]
fn reap(child: &mut Child) -> io::Result<Option<ExitStatus>> {
    if !leader_exited(child)? {
        return Ok(None);
    }
    // The unreaped child still owns the group ID while its descendants are stopped.
    terminate(child)?;
    child.try_wait()
}

#[cfg(not(unix))]
fn terminate(child: &mut Child) -> io::Result<()> {
    match child.kill() {
        Err(error) if child.try_wait()?.is_none() => Err(error),
        _ => Ok(()),
    }
}

#[cfg(not(unix))]
fn reap(child: &mut Child) -> io::Result<Option<ExitStatus>> {
    child.try_wait()
}

impl Drop for Control {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(unix)]
#[test]
fn research_control_stops_only_the_owned_process() {
    use std::{
        io::{BufRead, BufReader},
        sync::{mpsc, Arc},
    };
    let control = Arc::new(Control::default());
    let runner = Arc::clone(&control);
    let (started, ready) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "/bin/sleep 20 & printf 'ready\\n'; wait"]);
        runner.execute(command, b"", |stdout| {
            let mut stdout = BufReader::new(stdout);
            let mut line = String::new();
            stdout
                .read_line(&mut line)
                .map_err(|error| error.to_string())?;
            started.send(line).unwrap();
            stdout
                .read_line(&mut String::new())
                .map_err(|error| error.to_string())?;
            Ok(((), false))
        })
    });
    assert_eq!(
        ready.recv_timeout(Duration::from_secs(3)).unwrap(),
        "ready\n"
    );
    control.stop().unwrap();
    assert_eq!(worker.join().unwrap().unwrap_err(), "任务已停止");
    assert!(control.child.lock().unwrap().is_none());
}

#[cfg(unix)]
#[test]
fn research_control_closes_descendant_pipes_after_the_leader_exits() {
    use std::{io::Read, sync::mpsc};
    let (sender, receiver) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "/bin/sleep 20 & printf 'complete\\n'"]);
        let result = Control::default().execute(command, b"", |mut stdout| {
            let mut text = String::new();
            stdout
                .read_to_string(&mut text)
                .map_err(|e| e.to_string())?;
            Ok((text, false))
        });
        sender.send(result).unwrap();
    });
    let (text, status) = receiver
        .recv_timeout(Duration::from_secs(3))
        .unwrap()
        .unwrap();
    assert_eq!(text, "complete\n");
    assert!(status.success());
    worker.join().unwrap();

    let status = Control::default()
        .execute(Command::new("/usr/bin/true"), b"", |mut stdout| {
            io::copy(&mut stdout, &mut io::sink()).map_err(|error| error.to_string())?;
            Ok(((), false))
        })
        .unwrap()
        .1;
    assert!(status.success());
}
