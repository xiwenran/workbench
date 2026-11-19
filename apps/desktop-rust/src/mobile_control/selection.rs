use super::{
    save::{acknowledged, pause, relay},
    Action, Controller, HEIGHT, WIDTH,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    error::Error,
    io::{BufRead, Write},
    time::{Duration, Instant},
};
mod viewport;
pub(super) use viewport::{decode_frame, Evidence};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    album: String,
    count: u8,
    open_album: bool,
    view: View,
    interval_ms: u16,
    second_shot: Option<String>,
    next_requested: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum View {
    First,
    ScrollRequested,
    Second,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Screen {
    headings: Vec<String>,
    next: Vec<String>,
    controls: Vec<Control>,
    shot: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Control {
    text: String,
    x: u16,
    y: u16,
}

pub(super) fn run(
    controller: &mut Controller,
    input: &mut impl BufRead,
    output: &mut impl Write,
    id: u32,
    deadline: Instant,
    settings: Input,
    evidence: &Evidence,
) -> Result<(), Box<dyn Error>> {
    let interval = Duration::from_millis(u64::from(settings.interval_ms));
    guide(
        settings,
        relay(input, output, id, deadline),
        |gesture| {
            controller.issue(gesture, deadline)?;
            pause(deadline, interval)
        },
        |duration| pause(deadline, duration),
        |before, after, resumed| evidence.prove(before, after, resumed),
    )
}

fn guide(
    settings: Input,
    mut request: impl FnMut(&'static str) -> Result<Value, Box<dyn Error>>,
    mut send: impl FnMut(Action) -> Result<(), Box<dyn Error>>,
    mut delay: impl FnMut(Duration) -> Result<(), Box<dyn Error>>,
    mut prove_view: impl FnMut(&str, &str, bool) -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let Input {
        album,
        count,
        open_album,
        view,
        interval_ms,
        second_shot,
        next_requested,
    } = settings;
    if !album.strip_prefix("ND_").is_some_and(|suffix| {
        suffix.len() == 8
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) || !(1..=18).contains(&count)
        || interval_ms > 2_000
    {
        return Err("本次相册选图任务参数无效".into());
    }
    if view == View::ScrollRequested {
        return Err("选图滚动结果未知，保留原相册现场".into());
    }

    if next_requested {
        return editor(&read_screen(request("editor")?)?);
    }

    let mut screen = read_screen(request("screen")?)?;
    if open_album {
        if screen.headings.is_empty() {
            let camera = read_screen(request("camera")?)?;
            let (x, y) = position(&camera, "相册")?.ok_or("相机页面未确认相册按钮")?;
            gesture(&mut request, &mut send, Action::Tap { x, y })?;
            acknowledged(request("all_photos")?)?;
            gesture(&mut request, &mut send, Action::Tap { x: 563, y: 225 })?;
            let mut opened = false;
            for attempt in 0..5 {
                let listing = read_screen(request("screen")?)?;
                if let Some((x, y)) = position(&listing, &album)? {
                    delay(Duration::from_millis(350))?;
                    let current = read_screen(request("screen")?)?;
                    let (now_x, now_y) = position(&current, &album)?.ok_or("本次相册入口已变化")?;
                    if x.abs_diff(now_x) >= 4 || y.abs_diff(now_y) >= 4 {
                        return Err("本次相册入口位置未稳定".into());
                    }
                    gesture(&mut request, &mut send, Action::Tap { x: now_x, y: now_y })?;
                    screen = read_screen(request("opened_album")?)?;
                    opened = true;
                    break;
                }
                if attempt < 4 {
                    gesture(
                        &mut request,
                        &mut send,
                        Action::Swipe {
                            x1: 800,
                            y1: 2300,
                            x2: 800,
                            y2: 650,
                            duration_ms: 500,
                        },
                    )?;
                }
            }
            if !opened {
                return Err("未找到本任务相册".into());
            }
        }
        if selected(&screen, &album)? != 0 || view != View::First {
            return Err("本次相册打开状态与选图断点不符".into());
        }
    }

    let mut done = selected(&screen, &album)?;
    if screen.headings[0].trim() != album {
        let names: Vec<String> = serde_json::from_value(request("album_binding")?)?;
        if names.as_slice() != [album.as_str()] {
            return Err("截短的相册标题无法唯一对应本次相册".into());
        }
    }
    if open_album {
        acknowledged(request("album_open")?)?;
    }
    if done > count
        || (view == View::Second && (done < 12 || count <= 12))
        || (view == View::First && done > 12)
    {
        return Err("已选张数与原相册断点不符".into());
    }
    if view == View::Second {
        let original = second_shot
            .as_deref()
            .ok_or("缺少第二屏原始截图，保留选图断点")?;
        prove_view(original, &screen.shot, true)?;
    }
    if done < count {
        if view == View::First {
            let end = count.min(12);
            let last = pick(
                done,
                end,
                0,
                &album,
                &[710, 1110, 1505, 1905],
                &mut request,
                &mut send,
            )?;
            done = end;
            if count > 12 {
                let before = last.as_ref().unwrap_or(&screen);
                acknowledged(request("scroll_requested")?)?;
                gesture(
                    &mut request,
                    &mut send,
                    Action::Swipe {
                        x1: 650,
                        y1: 2000,
                        x2: 650,
                        y2: 1150,
                        duration_ms: 700,
                    },
                )?;
                let after = verify(&mut request, &album, done)?;
                prove_view(&before.shot, &after.shot, false)?;
                acknowledged(request("second")?)?;
            }
        }
        if count > 12 {
            pick(
                done,
                count,
                12,
                &album,
                &[1418, 1818],
                &mut request,
                &mut send,
            )?;
        }
    }
    acknowledged(request("next_requested")?)?;
    gesture(&mut request, &mut send, Action::Tap { x: 900, y: 2500 })?;
    delay(Duration::from_millis(800))?;
    editor(&read_screen(request("editor")?)?)
}

fn editor(screen: &Screen) -> Result<(), Box<dyn Error>> {
    let music = screen.controls.iter().any(|item| {
        item.y < 400 && matches!(item.text.as_str(), "选择音乐" | "选音乐" | "添加音乐")
    });
    let edit = screen.controls.iter().any(|item| {
        item.y > 400
            && matches!(
                item.text.as_str(),
                "文字" | "贴纸" | "裁剪" | "编辑" | "剪辑" | "滤镜"
            )
    });
    let picker = screen
        .controls
        .iter()
        .any(|item| matches!(item.text.as_str(), "相册" | "所有照片"));
    if !screen.headings.is_empty() || !music || !edit || picker || screen.next.is_empty() {
        return Err("尚未确认进入图文编辑页，保留下一步结果待核对".into());
    }
    Ok(())
}

fn gesture(
    request: &mut impl FnMut(&'static str) -> Result<Value, Box<dyn Error>>,
    send: &mut impl FnMut(Action) -> Result<(), Box<dyn Error>>,
    action: Action,
) -> Result<(), Box<dyn Error>> {
    acknowledged(request("foreground")?)?;
    send(action)
}

fn pick(
    start: u8,
    end: u8,
    offset: u8,
    album: &str,
    rows: &[u16],
    request: &mut impl FnMut(&'static str) -> Result<Value, Box<dyn Error>>,
    send: &mut impl FnMut(Action) -> Result<(), Box<dyn Error>>,
) -> Result<Option<Screen>, Box<dyn Error>> {
    let mut last = None;
    for index in start..end {
        let cell = usize::from(index - offset);
        gesture(
            request,
            send,
            Action::Tap {
                x: [333, 735, 1135][cell % 3],
                y: rows[cell / 3],
            },
        )?;
        if cell % 3 == 2 || index == end - 1 {
            last = Some(verify(request, album, index + 1)?);
        }
    }
    Ok(last)
}

fn verify(
    request: &mut impl FnMut(&'static str) -> Result<Value, Box<dyn Error>>,
    album: &str,
    count: u8,
) -> Result<Screen, Box<dyn Error>> {
    let frame = read_screen(request("screen")?)?;
    if selected(&frame, album)? != count {
        return Err(format!("抖音选中张数未核实为 {count}，停止选图").into());
    }
    Ok(frame)
}

fn read_screen(value: Value) -> Result<Screen, Box<dyn Error>> {
    Ok(serde_json::from_value(value)?)
}

fn position(screen: &Screen, text: &str) -> Result<Option<(u16, u16)>, Box<dyn Error>> {
    let mut controls = screen.controls.iter().filter(|button| button.text == text);
    let first = controls.next();
    if controls.next().is_some()
        || first.is_some_and(|button| button.x >= WIDTH || button.y >= HEIGHT)
    {
        return Err("相册入口位置无法唯一确认".into());
    }
    Ok(first.map(|button| (button.x, button.y)))
}

fn selected(screen: &Screen, album: &str) -> Result<u8, Box<dyn Error>> {
    let [heading] = screen.headings.as_slice() else {
        return Err("当前不是唯一的本任务相册，保留选图断点".into());
    };
    let heading = heading.trim().trim_end_matches(['…', '.']);
    if heading.len() < 8 || !album.starts_with(heading) {
        return Err("当前不是本任务相册，保留选图断点".into());
    }
    let mut found = None;
    for count in screen.next.iter().map(|text| next_count(text)) {
        let Some(count) = count? else {
            continue;
        };
        if found
            .replace(count)
            .is_some_and(|previous| previous != count)
        {
            return Err("相册存在冲突的选中张数".into());
        }
    }
    Ok(found.unwrap_or(0))
}

fn next_count(text: &str) -> Result<Option<u8>, Box<dyn Error>> {
    let text = text.trim_start();
    let Some(rest) = text.strip_prefix(['（', '(']) else {
        return Ok(None);
    };
    let rest = rest.trim_start();
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || !rest[digits..].trim_start().starts_with(['）', ')']) {
        return Err("抖音选图张数证据格式无效".into());
    }
    Ok(Some(rest[..digits].parse()?))
}

#[cfg(test)]
#[test]
fn mobile_selection_persists_scroll_before_swiping_and_titles_the_right_album() {
    use serde_json::json;
    use std::{cell::RefCell, collections::VecDeque};
    let trace = RefCell::new(Vec::new());
    let mut frames = VecDeque::from([11, 12, 12, 13]);
    guide(Input{album:"ND_0123abcd".into(),count:13,open_album:false,view:View::First,interval_ms:300, second_shot:None,next_requested:false},|kind| {
        trace.borrow_mut().push(kind.to_owned());
        if kind == "screen" {
            return Ok(json!({"headings":["ND_0123a…"],"next":[format!("（{}）",frames.pop_front().unwrap())],"controls":[],"shot":"fixture"}));
        }
        if kind == "album_binding" { return Ok(json!(["ND_0123abcd"])); }
        if kind == "editor" { return Ok(json!({"headings":[],"next":[""],"shot":"editor","controls":[{"text":"选择音乐","x":650,"y":220},{"text":"文字","x":100,"y":800}]})); }
        Ok(json!(true))
    },|action| {
        trace.borrow_mut().push(match action {
            Action::Tap{x,y}=>format!("{x},{y}"),
            Action::Swipe{..}=>"swipe".into(),
            _=>panic!("unrelated action"),
        });
        Ok(())
    },|_| Ok(()),|_,_,resumed| { assert!(!resumed); trace.borrow_mut().push("prove_view".into()); Ok(()) }).unwrap();
    let trace = trace.into_inner();
    assert_eq!(
        trace,
        [
            "screen",
            "album_binding",
            "foreground",
            "1135,1905",
            "screen",
            "scroll_requested",
            "foreground",
            "swipe",
            "screen",
            "prove_view",
            "second",
            "foreground",
            "333,1418",
            "screen",
            "next_requested",
            "foreground",
            "900,2500",
            "editor"
        ]
    );
    assert!(selected(
        &read_screen(
            json!({"headings":["ND_deadbeef"],"next":["（1）"],"controls":[],"shot":"fixture"})
        )
        .unwrap(),
        "ND_0123abcd"
    )
    .is_err());
}
