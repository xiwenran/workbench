use super::{
    monotonic_ns,
    save::{acknowledged, pause, relay},
    selection::{decode_frame, Evidence},
    text, Action, Controller, HEIGHT, WIDTH,
};
use image::{GenericImageView, RgbaImage};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    io::{self, BufRead, Write},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    title: String,
    tags: Vec<String>,
    count: u8,
    account: String,
    song: String,
    recovering: bool,
    interval_ms: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Button {
    text: String,
    x: u16,
    y: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Surface {
    shot: String,
    expires_at_ns: u64,
    buttons: Vec<Button>,
    fields: Option<Value>,
    foreground: bool,
}

pub(super) fn run(
    controller: &mut Controller,
    requests: &mut impl BufRead,
    replies: &mut impl Write,
    id: u32,
    deadline: Instant,
    settings: Input,
    evidence: &Evidence,
) -> Result<Value> {
    let interval = Duration::from_millis(u64::from(settings.interval_ms));
    guide(
        settings,
        relay(requests, replies, id, deadline),
        |x, y, expiry| {
            let base = Instant::now();
            let remaining = expiry
                .checked_sub(monotonic_ns()?)
                .filter(|value| (1..=500_000_000).contains(value))
                .ok_or("重开草稿界面证据已过期")?;
            controller.issue(
                Action::Tap { x, y },
                deadline.min(base + Duration::from_nanos(remaining)),
            )?;
            pause(deadline, interval)
        },
        |wait| pause(deadline, wait),
        |names, count| check_photos(evidence, names, count),
    )
}

fn guide(
    settings: Input,
    mut request: impl FnMut(&'static str) -> Result<Value>,
    mut tap: impl FnMut(u16, u16, u64) -> Result<()>,
    mut delay: impl FnMut(Duration) -> Result<()>,
    prove: impl FnOnce([&str; 4], u8) -> Result<String>,
) -> Result<Value> {
    if !(1..=18).contains(&settings.count)
        || settings.title.trim().is_empty()
        || settings.tags.len() != 5
        || settings.account.trim().is_empty()
        || settings.interval_ms > 2000
    {
        return Err("本次草稿回查资料无效".into());
    }
    acknowledged(request("reserve")?)?;
    let entry = request("entry")?;
    match entry.as_str() {
        Some("draft_list") => fixed(&mut request, &mut tap, "entry_list", 75, 225)?,
        Some("camera") if settings.recovering => {
            fixed(&mut request, &mut tap, "entry_camera", 80, 220)?
        }
        Some("camera") => return Err("仍在相机页，保存状态待核对".into()),
        Some("profile") => {}
        _ => return Err("草稿回查入口状态未知".into()),
    }
    let profile = surface(request("profile")?)?;
    if !profile
        .buttons
        .iter()
        .any(|button| button.text == "我的订单")
        || !profile
            .buttons
            .iter()
            .any(|button| button.text == settings.account)
    {
        return Err("当前主页不是本次草稿账号".into());
    }
    let (x, y) = position(&profile, |button| {
        button.text == "草稿箱"
            || (button.text.starts_with("草稿")
                && button.x < 400
                && (1300..1600).contains(&button.y))
    })?;
    tap(x, y, profile.expires_at_ns)?;
    delay(Duration::from_millis(400))?;
    let listing = surface(request("listing")?)?;
    tap(200, 575, listing.expires_at_ns)?;
    delay(Duration::from_millis(800))?;
    let editor = surface(request("editor")?)?;
    let editor_tools = editor.buttons.iter().any(|button| {
        button.y > 400
            && matches!(
                button.text.as_str(),
                "文字" | "贴纸" | "裁剪" | "编辑" | "剪辑" | "滤镜"
            )
    });
    let song = !settings.song.is_empty()
        && editor
            .buttons
            .iter()
            .any(|button| button.y < 400 && button.text.contains(&settings.song));
    if !editor_tools || !song || editor.buttons.iter().any(|button| button.text == "发布") {
        return Err("重开草稿未显示本次音乐所在的编辑页".into());
    }
    let (x, y) = position(&editor, |button| button.text == "下一步" && button.y > 2200)?;
    tap(x, y, editor.expires_at_ns)?;
    let mut form = surface(request("form")?)?;
    text::check_reopened(
        form.fields.take().ok_or("缺少原草稿填写页字段")?,
        &settings.title,
        &settings.tags,
    )?;
    let (x, y) = position(&form, |button| {
        button.text == "预览" && button.x > 800 && button.y < 550
    })?;
    tap(x, y, form.expires_at_ns)?;
    delay(Duration::from_millis(400))?;
    let preview = surface(request("preview")?)?;
    if !preview_page(&preview) {
        return Err("未读到图文预览页标志，保留回查断点".into());
    }
    let names = [
        listing.shot.as_str(),
        editor.shot.as_str(),
        form.shot.as_str(),
        preview.shot.as_str(),
    ];
    let digest = prove(names, settings.count)?;
    Ok(
        json!({"draft_list":listing.shot,"editor":editor.shot,"text":form.shot,"preview":preview.shot,
        "editor_sha256":digest,"image_count":settings.count}),
    )
}

fn surface(value: Value) -> Result<Surface> {
    let page: Surface = serde_json::from_value(value)?;
    if !page.foreground {
        return Err("抖音已离开前台，停止回查".into());
    }
    Ok(page)
}

fn preview_page(page: &Surface) -> bool {
    let marker = page.buttons.iter().any(|button| {
        button.y < 500
            && (matches!(
                button.text.as_str(),
                "退出预览" | "关闭预览" | "预览效果" | "返回编辑"
            ) || (button.text == "预览" && (400..=800).contains(&button.x)))
    });
    let conflict = page.buttons.iter().any(|button| {
        matches!(
            button.text.as_str(),
            "发布" | "发布设置" | "重试" | "加载中" | "正在加载" | "无法预览" | "网络异常"
        )
    });
    marker && !conflict
}

fn position(page: &Surface, predicate: impl Fn(&Button) -> bool) -> Result<(u16, u16)> {
    let mut matched = page.buttons.iter().filter(|button| predicate(button));
    let first = matched.next().ok_or("未唯一确认草稿回查按钮")?;
    if matched.next().is_some() || first.x >= WIDTH || first.y >= HEIGHT {
        return Err("草稿回查按钮位置无法唯一确认".into());
    }
    Ok((first.x, first.y))
}

fn fixed(
    request: &mut impl FnMut(&'static str) -> Result<Value>,
    tap: &mut impl FnMut(u16, u16, u64) -> Result<()>,
    callback: &'static str,
    x: u16,
    y: u16,
) -> Result<()> {
    let frame = surface(request(callback)?)?;
    tap(x, y, frame.expires_at_ns)
}

fn check_photos(evidence: &Evidence, names: [&str; 4], count: u8) -> Result<String> {
    let sequence = |name: &str| -> Result<u32> {
        Ok(name
            .strip_suffix(".png")
            .and_then(|stem| stem.split_once('-'))
            .ok_or("截图序号无效")?
            .1
            .parse()?)
    };
    let order = names
        .iter()
        .map(|name| sequence(name))
        .collect::<Result<Vec<_>>>()?;
    if !order.windows(2).all(|pair| pair[0] < pair[1]) {
        return Err("回查截图与本次页面顺序不符".into());
    }
    evidence.current_file(names[0])?;
    let mut raw_editor = evidence.current_file(names[1])?;
    let mut digest = Sha256::new();
    io::copy(&mut raw_editor, &mut digest)?;
    let form = decode_frame(evidence.current_file(names[2])?)?;
    let preview = decode_frame(evidence.current_file(names[3])?)?;
    let mut different = 0;
    let mut total = 0;
    for x in (100..1100).step_by(100) {
        for y in (350..2300).step_by(70) {
            let former = form.get_pixel(x, y).0;
            let latter = preview.get_pixel(x, y).0;
            different += usize::from(
                former[..3]
                    .iter()
                    .zip(latter)
                    .any(|(a, b)| a.abs_diff(b) > 24),
            );
            total += 1;
        }
    }
    if different * 6 < total {
        return Err("未确认图文预览页面已打开".into());
    }
    let preview = preview.into_rgba8();
    let segments = preview_runs(&preview, 2400);
    let observed = segments.len();
    if observed != usize::from(count) {
        return Err(format!("重开草稿实际识别 {observed} 张，原任务预期 {count} 张").into());
    }
    if !progress_band(&preview, &segments) {
        return Err("图文预览进度条形态无法确认，保留原草稿现场".into());
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn preview_runs(image: &RgbaImage, row: u32) -> Vec<(u32, u32)> {
    let mut length = 0;
    let mut runs = Vec::new();
    for x in 20..1170 {
        let [red, green, blue, alpha] = image.get_pixel(x, row).0;
        let premultiplied =
            [red, green, blue].map(|channel| (u16::from(channel) * u16::from(alpha) + 127) / 255);
        let low = *premultiplied.iter().min().unwrap();
        let high = *premultiplied.iter().max().unwrap();
        if low > 40 && high - low < 15 {
            length += 1;
        } else {
            if length > 15 {
                runs.push((x - length, x));
            }
            length = 0;
        }
    }
    if length > 15 {
        runs.push((1170 - length, 1170));
    }
    runs
}

fn progress_band(image: &RgbaImage, runs: &[(u32, u32)]) -> bool {
    if !runs.first().is_some_and(|(left, _)| *left <= 180)
        || !runs.last().is_some_and(|(_, right)| *right >= 1020)
    {
        return false;
    }
    [2399, 2401].into_iter().any(|row| {
        let adjacent = preview_runs(image, row);
        adjacent.len() == runs.len()
            && adjacent
                .iter()
                .zip(runs)
                .all(|((left, right), (other_left, other_right))| {
                    left.abs_diff(*other_left) <= 4 && right.abs_diff(*other_right) <= 4
                })
    })
}

#[cfg(test)]
#[test]
fn mobile_verification_checks_the_same_draft_before_opening_its_preview() {
    use std::cell::RefCell;
    let settings = || Input {
        title: "课程名称".into(),
        tags: ["甲", "乙", "丙", "丁", "戊"].map(str::to_owned).to_vec(),
        count: 5,
        account: "原账号".into(),
        song: "原音乐".into(),
        recovering: false,
        interval_ms: 300,
    };
    let buttons = |entries: Vec<(&str, u16, u16)>| {
        entries
            .into_iter()
            .map(|(text, x, y)| json!({"text":text,"x":x,"y":y}))
            .collect::<Vec<_>>()
    };
    let trace = RefCell::new(Vec::new());
    for body in ["额外正文 #甲 #乙 #丙 #丁 #戊", "#甲 #乙 #丙 #丁 #戊"] {
        trace.borrow_mut().clear();
        let result = guide(
            settings(),
            |step| {
                trace.borrow_mut().push(step.to_owned());
                let (shot, positions, content) = match step {
                    "reserve" => return Ok(json!(true)),
                    "entry" => return Ok(json!("profile")),
                    "profile" => (
                        "profile",
                        buttons(vec![
                            ("我的订单", 400, 400),
                            ("原账号", 250, 225),
                            ("草稿箱", 200, 1420),
                        ]),
                        Value::Null,
                    ),
                    "listing" => ("list", vec![], Value::Null),
                    "editor" => (
                        "edit",
                        buttons(vec![
                            ("原音乐", 650, 220),
                            ("文字", 100, 800),
                            ("下一步", 910, 2500),
                        ]),
                        Value::Null,
                    ),
                    "form" => (
                        "form",
                        buttons(vec![("预览", 1100, 225)]),
                        json!({"expires_at_ns":500,"controls":[
                    {"text":"预览","editable":false,"focused":false,"bounds":[1000,180,1180,280]},
                    {"text":"","actual_text":"课程名称","editable":true,"focused":false,"bounds":[200,1040,900,1170]},
                    {"text":"","actual_text":body,"editable":true,"focused":false,"bounds":[200,1200,900,1410]}]}),
                    ),
                    "preview" => (
                        "preview",
                        buttons(vec![("预览效果", 600, 220)]),
                        Value::Null,
                    ),
                    _ => panic!("unexpected callback"),
                };
                Ok(
                    json!({"shot":shot,"buttons":positions,"expires_at_ns":500,"fields":content,"foreground":true}),
                )
            },
            |x, y, _| {
                trace.borrow_mut().push(format!("{x},{y}"));
                Ok(())
            },
            |_| Ok(()),
            |names, count| {
                assert_eq!(names, ["list", "edit", "form", "preview"]);
                assert_eq!(count, 5);
                Ok("editor-sha".into())
            },
        );
        assert_eq!(trace.borrow()[0], "reserve");
        assert_eq!(result.is_ok(), !body.starts_with("额外"));
        assert_eq!(
            trace.borrow().iter().any(|step| step == "1100,225"),
            result.is_ok()
        );
        if let Ok(proof) = result {
            assert_eq!(proof["image_count"], 5);
        }
    }
}

#[cfg(test)]
#[test]
fn mobile_verification_preview_count_uses_the_original_rgb_row_rules() {
    use image::Rgba;
    let mut frame = RgbaImage::from_pixel(1200, 2670, Rgba([0, 0, 0, 255]));
    for (start, end, color) in [
        (20, 36, [82, 81, 88, 255]),
        (140, 175, [200, 205, 207, 255]),
        (400, 415, [200, 200, 200, 255]),
        (450, 500, [220, 20, 20, 255]),
        (800, 830, [220, 220, 220, 10]),
        (1150, 1170, [70, 70, 70, 255]),
    ] {
        for x in start..end {
            frame.put_pixel(x, 2400, Rgba(color));
        }
    }
    assert_eq!(preview_runs(&frame, 2400).len(), 3);
    assert!(!progress_band(&frame, &preview_runs(&frame, 2400)));
    let clean = RgbaImage::from_fn(1200, 2670, |x, y| {
        if (2399..=2400).contains(&y) && ((30..500).contains(&x) || (505..1120).contains(&x)) {
            Rgba([80, 80, 80, 255])
        } else {
            Rgba([0, 0, 0, 255])
        }
    });
    assert!(progress_band(&clean, &preview_runs(&clean, 2400)));
}
