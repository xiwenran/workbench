use super::{
    monotonic_ns, require_time, time_left, write_reply, Action, Controller, HEIGHT, WIDTH,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    error::Error,
    io::{BufRead, Write},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Point {
    x: u16,
    y: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    id: u32,
    callback_id: u8,
    value: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FreshMenu {
    buttons: Value,
    expires_at_ns: u64,
}

const MENU_FRESHNESS_NS: u64 = 500_000_000;

pub(super) fn run(
    controller: &mut Controller,
    requests: &mut impl BufRead,
    replies: &mut impl Write,
    id: u32,
    deadline: Instant,
    interval: u16,
) -> Result<(), Box<dyn Error>> {
    if interval > 2_000 {
        return Err("抖音草稿点击间隔无效".into());
    }
    let mut callback = relay(requests, replies, id, deadline);
    let mut tap = |point: Point, menu_expiry: Option<u64>| {
        let action_deadline = match menu_expiry {
            Some(expiry) => {
                let base = Instant::now();
                let remaining = expiry
                    .checked_sub(monotonic_ns()?)
                    .filter(|time| (1..=MENU_FRESHNESS_NS).contains(time))
                    .ok_or("存草稿按钮证据已失效，保留原任务待核对")?;
                deadline.min(base + Duration::from_nanos(remaining))
            }
            None => deadline,
        };
        controller.issue(
            Action::Tap {
                x: point.x,
                y: point.y,
            },
            action_deadline,
        )?;
        pause(deadline, Duration::from_millis(u64::from(interval)))
    };
    guide(&mut callback, &mut tap, || {
        pause(deadline, Duration::from_millis(700))
    })
}

pub(super) fn relay<'a>(
    requests: &'a mut impl BufRead,
    replies: &'a mut impl Write,
    id: u32,
    deadline: Instant,
) -> impl FnMut(&'static str) -> Result<Value, Box<dyn Error>> + 'a {
    let mut callback_id = 0u8;
    move |kind| {
        time_left(deadline)?;
        callback_id = callback_id.checked_add(1).ok_or("手机状态回执过多")?;
        write_reply(
            replies,
            &json!({"id":id,"callback_id":callback_id,"callback":kind}),
        )?;
        let input = read_callback(requests, libc::STDIN_FILENO, deadline)?;
        let response: Reply = serde_json::from_slice(&input)?;
        if (response.id, response.callback_id) != (id, callback_id) {
            return Err("抖音草稿状态回执与本次操作不符".into());
        }
        time_left(deadline)?;
        Ok(response.value)
    }
}

fn read_callback(
    requests: &mut impl BufRead,
    fd: std::os::fd::RawFd,
    deadline: Instant,
) -> Result<Vec<u8>, Box<dyn Error>> {
    let mut line = Vec::new();
    loop {
        // The host writes exactly one response after the callback. Poll every
        // chunk so a partial response cannot hold a live control socket open.
        crate::mobile_ui::wait(fd, libc::POLLIN, deadline)
            .map_err(|_| "等待原任务状态回执超时，已断开手机控制")?;
        let available = requests.fill_buf()?;
        let end = available.iter().position(|byte| *byte == b'\n');
        let count = end.map_or(available.len(), |index| index + 1);
        if count == 0 || line.len() + count > 24 * 1024 {
            return Err("抖音草稿未收到本次回执".into());
        }
        line.extend_from_slice(&available[..count]);
        requests.consume(count);
        if end.is_some() {
            return Ok(line);
        }
    }
}

pub(super) fn pause(deadline: Instant, delay: Duration) -> Result<(), Box<dyn Error>> {
    require_time(deadline, delay)?;
    thread::sleep(delay);
    Ok(())
}

fn guide(
    mut request: impl FnMut(&'static str) -> Result<Value, Box<dyn Error>>,
    mut tap: impl FnMut(Point, Option<u64>) -> Result<(), Box<dyn Error>>,
    settle: impl FnOnce() -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let back = Point { x: 75, y: 225 };
    acknowledged(request("foreground")?)?;
    tap(back, None)?;
    settle()?;
    acknowledged(request("foreground")?)?;
    tap(back, None)?;
    let first = target(request("menu")?)?;
    acknowledged(request("reserve")?)?;
    acknowledged(request("foreground")?)?;
    let fresh: FreshMenu = serde_json::from_value(request("fresh_menu")?)?;
    let current = target(fresh.buttons)?;
    if current != first {
        return Err("存草稿按钮位置变化，保留原任务待核对".into());
    }
    tap(current, Some(fresh.expires_at_ns))?;
    acknowledged(request("album")?)?;
    acknowledged(request("saved")?)?;
    acknowledged(request("foreground")?)?;
    tap(Point { x: 80, y: 220 }, None)?;
    acknowledged(request("profile")?)?;
    Ok(())
}

pub(super) fn acknowledged(value: Value) -> Result<(), Box<dyn Error>> {
    if value != true {
        return Err("抖音草稿未确认本次保存状态".into());
    }
    Ok(())
}

fn target(value: Value) -> Result<Point, Box<dyn Error>> {
    let rows: Vec<Point> = serde_json::from_value(value)?;
    let [point] = rows.as_slice() else {
        return Err("未唯一确认存草稿按钮，停止保存".into());
    };
    if point.x >= WIDTH || point.y >= HEIGHT {
        return Err("存草稿按钮坐标越界".into());
    }
    Ok(*point)
}

#[cfg(test)]
#[test]
fn mobile_save_persists_intent_before_one_tap_and_stops_on_unknown_result() {
    use std::cell::RefCell;
    let trace = RefCell::new(Vec::new());
    let result = guide(
        |kind| {
            trace.borrow_mut().push(kind.into());
            match kind {
                "menu" => Ok(json!([{"x":500,"y":2300}])),
                "fresh_menu" => Ok(json!({"buttons":[{"x":500,"y":2300}],"expires_at_ns":200})),
                "album" => Err("device disconnected".into()),
                _ => Ok(json!(true)),
            }
        },
        |point, expires| {
            if point.x == 500 {
                assert_eq!(expires, Some(200));
            }
            trace.borrow_mut().push(format!("{},{}", point.x, point.y));
            Ok(())
        },
        || Ok(()),
    );
    assert!(result.is_err());
    assert_eq!(
        trace.into_inner(),
        [
            "foreground",
            "75,225",
            "foreground",
            "75,225",
            "menu",
            "reserve",
            "foreground",
            "fresh_menu",
            "500,2300",
            "album"
        ]
    );
    assert!(target(json!([{"x":10,"y":20},{"x":20,"y":30}])).is_err());
}

#[cfg(test)]
#[test]
fn mobile_save_rejects_a_partial_reply_when_the_parent_stalls() {
    use std::{
        io::{self, BufReader},
        os::fd::AsRawFd,
    };
    let (reader, mut writer) = io::pipe().unwrap();
    let fd = reader.as_raw_fd();
    writer.write_all(b"{").unwrap();
    let result = read_callback(
        &mut BufReader::new(reader),
        fd,
        Instant::now() + Duration::from_millis(40),
    );
    assert!(result.unwrap_err().to_string().contains("超时"));
}
