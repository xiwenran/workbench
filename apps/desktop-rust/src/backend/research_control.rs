use std::{
    io::Write,
    process::{Child, ChildStdout, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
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
            if child.kill().is_err() && !child.try_wait().is_ok_and(|status| status.is_some()) {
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
            let _ = child.kill();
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
        mut command: Command,
        input: &[u8],
        consume: impl FnOnce(ChildStdout) -> Result<(T, bool), String>,
    ) -> Result<(T, ExitStatus), String> {
        let (stdin, stdout) = {
            let mut slot = self.child.lock().map_err(|_| "研究程序状态不可用")?;
            if self.stopping() {
                return Err("任务已停止".into());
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
        let result = (|| {
            stdin
                .ok_or("研究请求无法提交")?
                .write_all(input)
                .map_err(|_| "研究请求无法提交")?;
            consume(stdout.ok_or("研究响应无法读取")?)
        })();
        let kill = result.as_ref().map_or(true, |(_, early)| *early);
        let status = self.wait_child(kill)?;
        if self.stopping() {
            return Err("任务已停止".into());
        }
        result.map(|(value, _)| (value, status))
    }

    fn wait_child(&self, kill: bool) -> Result<ExitStatus, String> {
        loop {
            {
                let mut slot = self.child.lock().map_err(|_| "研究程序状态不可用")?;
                let child = slot.as_mut().ok_or("研究程序退出未确认")?;
                if kill || self.stopping() {
                    let _ = child.kill();
                }
                if let Some(status) = child.try_wait().map_err(|_| "研究程序退出未确认")? {
                    slot.take();
                    return Ok(status);
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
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
        command.args(["-c", "printf 'ready\\n'; exec /bin/sleep 20"]);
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
