use super::{
    monotonic_ns,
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

const TITLE: (u16, u16) = (290, 1100);
const BODY: (u16, u16) = (300, 1290);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    title: String,
    tags: Vec<String>,
    truncated_title: Option<String>,
    song: String,
    enter_form: bool,
    verify_only: bool,
    interval_ms: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Screen {
    expires_at_ns: u64,
    controls: Vec<Node>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    text: String,
    bounds: [u16; 4],
    editable: bool,
    actual_text: Option<String>,
    focused: bool,
}

pub(super) fn run(
    controller: &mut Controller,
    input: &mut impl BufRead,
    output: &mut impl Write,
    id: u32,
    deadline: Instant,
    settings: Input,
) -> Result<(), Box<dyn Error>> {
    let interval = Duration::from_millis(u64::from(settings.interval_ms));
    guide(
        settings,
        relay(input, output, id, deadline),
        |action, expiry| {
            let base = Instant::now();
            let remaining = expiry
                .checked_sub(monotonic_ns()?)
                .filter(|value| (1..=500_000_000).contains(value))
                .ok_or("填写页证据已过期，保留现场")?;
            let tapped = matches!(action, Action::Tap { .. });
            controller.issue(action, deadline.min(base + Duration::from_nanos(remaining)))?;
            if tapped {
                pause(deadline, interval)?;
            }
            Ok(())
        },
        |duration| pause(deadline, duration),
    )
}

type FlowResult<T> = Result<T, Box<dyn Error>>;

fn guide(
    settings: Input,
    mut request: impl FnMut(&'static str) -> FlowResult<Value>,
    mut send: impl FnMut(Action, u64) -> FlowResult<()>,
    mut delay: impl FnMut(Duration) -> FlowResult<()>,
) -> FlowResult<()> {
    let title = settings.title.trim();
    if title.is_empty()
        || title.chars().count() > 20
        || title.chars().any(char::is_control)
        || settings.tags.len() != 5
        || settings.interval_ms > 2000
    {
        return Err("本次填写资料有误".into());
    }
    let mut tags = Vec::new();
    for tag in &settings.tags {
        let tag = tag.trim_start_matches('#');
        if tag.is_empty()
            || tag.len() > 400
            || tag
                .chars()
                .any(|ch| ch == '#' || ch.is_whitespace() || ch.is_control())
            || tags.contains(&tag)
        {
            return Err("本次资料须包含五个不同话题".into());
        }
        tags.push(tag);
    }
    let mut screen = read(&mut request, "screen")?;
    if settings.verify_only {
        return verify(&screen, title, &tags);
    }
    let in_form = fields(&screen).is_ok();
    let in_editor = !in_form && next(&screen, &settings.song).is_ok();
    if !in_form && !in_editor {
        screen = read(&mut request, "form")?;
        fields(&screen)?;
    }
    if settings.enter_form {
        acknowledged(request("reserve")?)?;
        if in_editor {
            screen = read(&mut request, "screen")?;
        }
    }
    if in_editor && fields(&screen).is_err() {
        let (x, y) = next(&screen, &settings.song)?;
        send(Action::Tap { x, y }, screen.expires_at_ns)?;
        screen = read(&mut request, "form")?;
    }
    let (first, _) = fields(&screen)?;
    if value(first)?.trim() != title {
        if !value(first)?.is_empty() {
            let previous = value(first)?.trim();
            let old = settings
                .truncated_title
                .as_deref()
                .filter(|old| *old == previous)
                .ok_or("标题已有其他内容，保留原文")?;
            send(
                Action::Tap {
                    x: TITLE.0,
                    y: TITLE.1,
                },
                screen.expires_at_ns,
            )?;
            delay(Duration::from_millis(500))?;
            let focused = read(&mut request, "screen")?;
            require_title(&focused, |text| text.trim() == old)?;
            require_focus(&focused, TITLE)?;
            send(
                Action::Key {
                    key: 4,
                    modifiers: 1,
                },
                focused.expires_at_ns,
            )?;
            delay(Duration::from_millis(200))?;
            let selected = read(&mut request, "screen")?;
            require_title(&selected, |text| text.trim() == old)?;
            require_focus(&selected, TITLE)?;
            send(
                Action::Key {
                    key: 42,
                    modifiers: 0,
                },
                selected.expires_at_ns,
            )?;
            delay(Duration::from_millis(200))?;
            screen = read(&mut request, "screen")?;
            require_title(&screen, str::is_empty)?;
        }
        paste(
            &mut request,
            &mut send,
            &mut delay,
            &screen,
            TITLE,
            title.to_owned(),
            |frame| require_title(frame, str::is_empty),
        )?;
        screen = read(&mut request, "screen")?;
        require_title(&screen, |value| value.trim() == title)?;
    }
    let (shown_title, shown_body) = fields(&screen)?;
    if value(shown_title)?.trim() != title {
        return Err("标题回读与原任务不符".into());
    }
    if !exact_tags(value(shown_body)?, &tags) {
        if !value(shown_body)?.is_empty() {
            return Err("正文已有其他内容，保留原文".into());
        }
        let mut phrase = tags
            .iter()
            .map(|tag| format!("#{tag}"))
            .collect::<Vec<_>>()
            .join(" ");
        phrase.push(' ');
        paste(
            &mut request,
            &mut send,
            &mut delay,
            &screen,
            BODY,
            phrase,
            |frame| {
                require_title(frame, |value| value.trim() == title)?;
                if !value(fields(frame)?.1)?.is_empty() {
                    return Err("正文状态已变化，停止追加".into());
                }
                Ok(())
            },
        )?;
        screen = read(&mut request, "screen")?;
    }
    verify(&screen, title, &tags)
}

fn paste(
    request: &mut impl FnMut(&'static str) -> FlowResult<Value>,
    send: &mut impl FnMut(Action, u64) -> FlowResult<()>,
    delay: &mut impl FnMut(Duration) -> FlowResult<()>,
    initial: &Screen,
    point: (u16, u16),
    text: String,
    check: impl Fn(&Screen) -> FlowResult<()>,
) -> FlowResult<()> {
    check(initial)?;
    send(
        Action::Tap {
            x: point.0,
            y: point.1,
        },
        initial.expires_at_ns,
    )?;
    delay(Duration::from_millis(500))?;
    let focused = read(request, "screen")?;
    check(&focused)?;
    require_focus(&focused, point)?;
    send(Action::Clipboard { text }, focused.expires_at_ns)?;
    delay(Duration::from_millis(200))?;
    let current = read(request, "screen")?;
    check(&current)?;
    require_focus(&current, point)?;
    send(
        Action::Key {
            key: 25,
            modifiers: 1,
        },
        current.expires_at_ns,
    )?;
    delay(Duration::from_millis(200))
}

fn read(
    request: &mut impl FnMut(&'static str) -> FlowResult<Value>,
    kind: &'static str,
) -> FlowResult<Screen> {
    Ok(serde_json::from_value(request(kind)?)?)
}

fn next(screen: &Screen, song: &str) -> FlowResult<(u16, u16)> {
    let editor = screen.controls.iter().any(|item| {
        item.bounds[1] >= 400
            && matches!(
                item.text.trim(),
                "文字" | "贴纸" | "裁剪" | "编辑" | "剪辑" | "滤镜"
            )
    });
    let audio = !song.is_empty()
        && screen
            .controls
            .iter()
            .any(|item| item.bounds[1] < 400 && item.text.contains(song));
    let publish = screen
        .controls
        .iter()
        .any(|item| item.text.trim() == "发布");
    let mut buttons = screen
        .controls
        .iter()
        .filter(|item| item.text.trim() == "下一步" && item.bounds[1] >= 2200);
    let button = buttons
        .next()
        .filter(|_| editor && audio && !publish)
        .ok_or("未确认本次编辑页和下一步按钮")?;
    if buttons.next().is_some() {
        return Err("下一步按钮无法唯一定位".into());
    }
    let [left, top, right, bottom] = button.bounds;
    if left >= right || top >= bottom || right > WIDTH || bottom > HEIGHT {
        return Err("下一步按钮位置无效".into());
    }
    Ok((left + (right - left) / 2, top + (bottom - top) / 2))
}

fn fields(screen: &Screen) -> FlowResult<(&Node, &Node)> {
    if !screen
        .controls
        .iter()
        .any(|item| item.text.trim() == "预览")
    {
        return Err("尚未确认原草稿填写页".into());
    }
    let title = find_field(screen, TITLE)?;
    let body = find_field(screen, BODY)?;
    if std::ptr::eq(title, body) {
        return Err("标题和正文的输入区域无法区分".into());
    }
    Ok((title, body))
}

fn find_field(screen: &Screen, point: (u16, u16)) -> FlowResult<&Node> {
    let mut fields = screen.controls.iter().filter(|node| {
        let [left, top, right, bottom] = node.bounds;
        node.editable
            && left <= point.0
            && point.0 < right
            && top <= point.1
            && point.1 < bottom
            && right <= WIDTH
            && bottom <= HEIGHT
    });
    let target = fields.next().ok_or("填写页目标输入区域无法确认")?;
    if fields.next().is_some() {
        return Err("填写页目标输入区域不唯一".into());
    }
    Ok(target)
}

fn require_title(screen: &Screen, expected: impl Fn(&str) -> bool) -> FlowResult<()> {
    if !expected(value(fields(screen)?.0)?) {
        return Err("标题状态与本次任务不符".into());
    }
    Ok(())
}

fn require_focus(screen: &Screen, point: (u16, u16)) -> FlowResult<()> {
    let target = find_field(screen, point)?;
    if !target.focused
        || screen
            .controls
            .iter()
            .filter(|node| node.editable && node.focused)
            .count()
            != 1
    {
        return Err("当前键盘焦点不属于本次输入框，停止输入".into());
    }
    Ok(())
}

fn value(field: &Node) -> FlowResult<&str> {
    field
        .actual_text
        .as_deref()
        .ok_or_else(|| "输入框实际文字无法区分，保留现场".into())
}

fn verify(screen: &Screen, title: &str, tags: &[&str]) -> FlowResult<()> {
    require_title(screen, |text| text.trim() == title)?;
    if !exact_tags(value(fields(screen)?.1)?, tags) {
        return Err("手机未回读本次五个话题的原顺序".into());
    }
    Ok(())
}

pub(super) fn check_reopened(value: Value, title: &str, tags: &[String]) -> FlowResult<()> {
    let frame: Screen = serde_json::from_value(value)?;
    let expected = tags
        .iter()
        .map(|tag| tag.trim_start_matches('#'))
        .collect::<Vec<_>>();
    verify(&frame, title.trim(), &expected)
}

fn exact_tags(value: &str, tags: &[&str]) -> bool {
    value
        .split_whitespace()
        .map(|tag| tag.strip_prefix('#'))
        .eq(tags.iter().copied().map(Some))
}

#[cfg(test)]
#[test]
fn mobile_fill_preserves_existing_prose_and_verifies_all_five_topics_in_order() {
    use serde_json::json;
    use std::collections::VecDeque;
    let settings = || Input {
        title: "原题".into(),
        tags: ["甲", "乙", "丙", "丁", "戊"].map(str::to_owned).to_vec(),
        truncated_title: None,
        song: String::new(),
        enter_form: false,
        verify_only: false,
        interval_ms: 300,
    };
    let frame = |body: &str, focused_body: bool| {
        json!({"expires_at_ns":500,"controls":[
            {"text":"预览","bounds":[10,300,150,400],"editable":false,"focused":false},
            {"text":"原题","actual_text":"原题","bounds":[200,1040,900,1170],"editable":true,"focused":!focused_body},
            {"text":body,"actual_text":body,"bounds":[200,1200,900,1420],"editable":true,"focused":focused_body}
        ]})
    };
    assert!(guide(
        settings(),
        |_| Ok(frame("添加描述", true)),
        |_, _| panic!("occupied body must be preserved"),
        |_| Ok(())
    )
    .is_err());
    let mut count = 0;
    assert!(guide(
        settings(),
        |_| Ok(frame("", false)),
        |action, _| {
            assert!(matches!(action, Action::Tap { x: 300, y: 1290 }));
            count += 1;
            Ok(())
        },
        |_| Ok(())
    )
    .is_err());
    assert_eq!(count, 1);
    let mut frames = VecDeque::from([
        frame("", false),
        frame("", true),
        frame("", true),
        frame("#甲 #乙 #丙 #丁 #戊", true),
    ]);
    let mut actions = Vec::new();
    guide(
        settings(),
        |_| Ok(frames.pop_front().unwrap()),
        |action, expires| {
            assert_eq!(expires, 500);
            actions.push(match action {
                Action::Tap { x, y } => format!("{x},{y}"),
                Action::Clipboard { text } => text,
                Action::Key {
                    key: 25,
                    modifiers: 1,
                } => "paste".into(),
                _ => panic!("unexpected action"),
            });
            Ok(())
        },
        |_| Ok(()),
    )
    .unwrap();
    assert_eq!(actions, ["300,1290", "#甲 #乙 #丙 #丁 #戊 ", "paste"]);
    assert!(!exact_tags(
        "#甲 #乙 #丁 #丙 #戊",
        &["甲", "乙", "丙", "丁", "戊"]
    ));
    let mut checking = settings();
    checking.verify_only = true;
    assert!(guide(
        checking,
        |_| Ok(frame("用户原文 #甲 #乙 #丙 #丁 #戊", false)),
        |_, _| panic!("readback must not use input"),
        |_| Ok(())
    )
    .is_err());
    let mut resumed = settings();
    resumed.song = "原音乐".into();
    let mut page = VecDeque::from([
        json!({"expires_at_ns":500,"controls":[
            {"text":"原音乐","bounds":[600,160,700,260],"editable":false,"focused":false},
            {"text":"文字","bounds":[600,700,850,840],"editable":false,"focused":false},
            {"text":"下一步","bounds":[820,2450,1020,2550],"editable":false,"focused":false}
        ]}),
        frame("#甲 #乙 #丙 #丁 #戊", false),
    ]);
    guide(
        resumed,
        |kind| {
            assert!(kind == "screen" || kind == "form");
            Ok(page.pop_front().unwrap())
        },
        |action, _| {
            assert!(matches!(action, Action::Tap { x: 920, y: 2500 }));
            Ok(())
        },
        |_| Ok(()),
    )
    .unwrap();
}
