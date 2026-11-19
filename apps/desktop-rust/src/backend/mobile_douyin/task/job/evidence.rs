use super::{stamp, Backend, Phone, Record, Result, Runner};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashSet},
    thread,
    time::{Duration, Instant},
};

const CAMERA: &str = "com.ss.android.ugc.aweme.shortvideo.ui.VideoRecordNewActivity";
const DRAFT_BOX: &str = "com.ss.android.ugc.aweme.tools.draftui.draftbox.DraftBoxActivity";

#[derive(Deserialize)]
struct Node {
    text: String,
    x: u32,
    y: u32,
    bounds: [u32; 4],
    editable: bool,
    clickable: bool,
    resource_id: String,
    actual_text: Option<String>,
    focused: Option<bool>,
    input_hint: Option<String>,
}

pub(in crate::backend::mobile_douyin::task) fn profile_account(
    phone: &mut Phone,
    active: &impl Fn() -> Result<()>,
) -> Result<String> {
    let until = Instant::now() + Duration::from_secs(20);
    let frame = if phone.activity(until, active)?.as_deref() == Some(DRAFT_BOX) {
        phone.tap(75, 225, until, active)?;
        wait(phone, "我的订单", 12, until, active)?
    } else {
        read(phone, until, active)?
    };
    if !frame.has("我的订单") {
        return Err("请解锁手机并打开当前抖音账号的「我」页".into());
    }
    account_name(&frame.nodes)
}

fn account_name(nodes: &[Node]) -> Result<String> {
    let names: HashSet<_> = nodes
        .iter()
        .filter(|node| {
            !node.clickable
                && !node.editable
                && node.resource_id.is_empty()
                && (121..360).contains(&node.y)
                && node.bounds[0] < 100
                && node.bounds[2] > 400
                && !node.text.contains(['\n', '\r'])
                && (2..=80).contains(&node.text.chars().count())
                && !node.text.trim().is_empty()
        })
        .map(|node| node.text.as_str())
        .collect();
    if names.len() != 1 {
        return Err("当前抖音主页名称无法唯一读取，请停在完整的「我」页后继续".into());
    }
    Ok(names.into_iter().collect())
}

struct Frame {
    shot: String,
    expires: u64,
    nodes: Vec<Node>,
}
impl Frame {
    fn has(&self, text: &str) -> bool {
        self.nodes.iter().any(|node| node.text.contains(text))
    }
    fn labels(&self, accept: impl Fn(&Node) -> bool) -> Vec<Value> {
        let mut seen = HashSet::new();
        self.nodes
            .iter()
            .filter(|node| accept(node))
            .filter(|node| seen.insert((node.text.trim(), node.x, node.y)))
            .map(|node| json!({"text":node.text.trim(),"x":node.x,"y":node.y}))
            .collect()
    }
}

fn read(phone: &mut Phone, until: Instant, active: &impl Fn() -> Result<()>) -> Result<Frame> {
    let started = crate::mobile_control::monotonic_ns()?;
    let screen = phone.screen(until, active)?;
    let nodes = serde_json::from_value(Value::Array(screen.nodes))?;
    phone.foreground(until, active)?;
    Ok(Frame {
        shot: screen.shot,
        expires: expiry(started)?,
        nodes,
    })
}

fn expiry(started: u64) -> Result<u64> {
    Ok((started + 3_000_000_000).min(crate::mobile_control::monotonic_ns()? + 500_000_000))
}

fn wait(
    phone: &mut Phone,
    text: &str,
    time: u64,
    until: Instant,
    active: &impl Fn() -> Result<()>,
) -> Result<Frame> {
    let end = until.min(Instant::now() + Duration::from_secs(time));
    while Instant::now() < end {
        let frame = read(phone, end, active)?;
        if frame.has(text) {
            return Ok(frame);
        }
        thread::sleep(Duration::from_millis(300));
    }
    Err(format!("手机未回读到「{text}」").into())
}

pub(super) fn home(
    phone: &mut Phone,
    state: &Value,
    until: Instant,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let mut frame = if phone.activity(until, active)?.as_deref() == Some(DRAFT_BOX) {
        phone.tap(75, 225, until, active)?;
        wait(phone, "我的订单", 12, until, active)?
    } else {
        read(phone, until, active)?
    };
    if frame.has("草稿箱") && !frame.has("我的订单") {
        phone.tap(75, 225, until, active)?;
        frame = wait(phone, "我的订单", 12, until, active)?;
    }
    let account = state["account"]
        .as_str()
        .filter(|account| !account.is_empty())
        .ok_or("原草稿缺少账号")?;
    if !frame.has("我的订单") || !frame.nodes.iter().any(|node| node.text.trim() == account) {
        return Err("当前抖音主页与本次草稿账号不符".into());
    }
    Ok(())
}

pub(super) fn selection(
    backend: &Backend,
    runner: &Runner,
    serial: &str,
    phone: &mut Phone,
    record: &mut Record<'_>,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let album = record.state["album"]
        .as_str()
        .ok_or("原任务相册缺失")?
        .to_owned();
    let run = record.state["run_id"].as_str().ok_or("原任务编号缺失")?;
    if !super::super::run_id(run) || album != format!("ND_{run}") {
        return Err("原相册归属已变化".into());
    }
    let view = record.state["selection_view"].as_str().unwrap_or("first");
    let count = record.state["images"]
        .as_array()
        .ok_or("原草稿图片清单缺失")?
        .len();
    let settings = json!({"album":album,"count":count,"open_album":record.state["status"]=="ui_started", "view":view,
        "interval_ms":300,"second_shot":record.state["selection_second_shot"],
        "next_requested":record.state["selection_next_requested"]==true});
    let mut last_shot = None;
    phone.action(json!({"kind":"select_images","selection":settings}),75,active,|phone,kind,until| {
        let frame=match kind {
            "foreground"=>{phone.foreground(until,active)?;return Ok(json!(true));}
            "screen"=>read(phone,until,active)?,
            "camera" if record.state["status"]=="ui_started"=>{
                expect_activity(phone,CAMERA,until,active)?;
                wait(phone,"选择音乐",3,until,active)?
            }
            "all_photos" if record.state["status"]=="ui_started"=>{wait(phone,"所有照片",12,until,active)?;return Ok(json!(true));}
            "opened_album" if record.state["status"]=="ui_started"=>wait(phone,&album[..7],12,until,active)?,
            "album_binding"=>{
                let prefix=&album[..7];
                let query=format!("content query --uri content://media/external/images/media --projection bucket_display_name --where \"bucket_display_name LIKE '{prefix}%'\"");
                let rows=super::super::device::command(runner,&["-s",serial,"shell",&query],None,&backend.closing)?;
                let names:BTreeSet<_>=rows.lines().filter(|line|line.starts_with("Row:")).filter_map(|line|line.split_once(" bucket_display_name=").map(|(_,name)|name.trim()))
                    .filter(|name|name.starts_with(prefix)).collect();
                return Ok(json!(names));
            }
            "album_open" if record.state["status"]=="ui_started"=>{record.change(Some("album_open"),json!({}))?;return Ok(json!(true));}
            "scroll_requested" if record.state["status"]=="album_open"&&record.state["selection_view"].as_str().unwrap_or("first")=="first"=>{
                record.change(None,json!({"selection_view":"scroll_requested"}))?;return Ok(json!(true));
            }
            "second" if record.state["status"]=="album_open"&&record.state["selection_view"]=="scroll_requested"=>{
                let file=last_shot.as_deref().ok_or("缺少原相册第二屏证据")?;
                record.change(None,json!({"selection_view":"second","selection_second_shot":file}))?;return Ok(json!(true));
            }
            "next_requested" if record.state["status"]=="album_open"&&record.state["selection_next_requested"]!=true=>{
                record.change(None,json!({"selection_next_requested":true}))?;return Ok(json!(true));
            }
            "editor" if record.state["selection_next_requested"]==true=>read(phone,until,active)?,
            _=>return Err("相册选图操作与原任务状态不符".into()),
        };
        last_shot=Some(frame.shot.clone());
        selection_frame(frame,&album)
    })?;
    record.change(Some("images_selected"), json!({}))
}

fn selection_frame(frame: Frame, album: &str) -> Result<Value> {
    let mut seen = HashSet::new();
    let headings: Vec<_> = frame
        .nodes
        .iter()
        .filter_map(|node| {
            let text = node.text.trim();
            (node.y < 350 && text.starts_with("ND_") && seen.insert(text)).then_some(text)
        })
        .collect();
    let controls = frame.labels(|node| {
        matches!(
            node.text.trim(),
            "相册"
                | "所有照片"
                | "选择音乐"
                | "选音乐"
                | "添加音乐"
                | "文字"
                | "贴纸"
                | "裁剪"
                | "编辑"
                | "剪辑"
                | "滤镜"
        ) || node.text.trim() == album
    });
    let text: String = frame.nodes.iter().map(|node| node.text.as_str()).collect();
    let next: Vec<String> = text
        .splitn(10, "下一步")
        .skip(1)
        .map(|label| label.chars().take(48).collect())
        .collect();
    if next.len() > 8 || headings.len() > 8 || controls.len() > 24 {
        return Err("手机相册界面证据冲突".into());
    }
    Ok(json!({"headings":headings,"controls":controls,"next":next,"shot":frame.shot}))
}

pub(super) fn music(
    phone: &mut Phone,
    record: &mut Record<'_>,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let phase = record.state["status"]
        .as_str()
        .ok_or("原草稿音乐状态缺失")?
        .to_owned();
    let policy = json!({"name":record.state["music"],"artist":optional(&record.state["music_artist"]),
        "version":optional(&record.state["music_version"]),"fallback":record.state["music_fallback"].as_str().unwrap_or("stop")});
    let apply = phase != "music_use_requested";
    let mut seen = HashSet::new();
    if apply {
        let preferred = preference(record)?;
        let mut selected = phone.action(
            json!({"kind":"find_music","music":{"policy":policy,"preferred":preferred,
            "enter":phase=="images_selected","interval_ms":300}}),
            75,
            active,
            |phone, kind, until| {
                if kind == "reserve_search" && record.state["status"] == "images_selected" {
                    record.change(Some("music_search"), json!({}))?;
                    return Ok(json!(true));
                }
                music_frame(phone, kind, until, active, &mut seen)
            },
        )?;
        track(&selected)?;
        let shot = path_for(phone, &selected["screenshot"], &seen)?;
        selected["screenshot"] = json!(shot);
        selected["requested_name"] = policy["name"].clone();
        selected["requested_artist"] = policy["artist"].clone();
        selected["requested_version"] = policy["version"].clone();
        if record.state["status"] != "music_search" {
            return Err("原草稿搜索状态已变化".into());
        }
        record.change(
            Some("music_use_requested"),
            json!({"music_selection":selected}),
        )?;
    }
    let mut selected = record.state["music_selection"].clone();
    let result=phone.action(json!({"kind":"use_music","music":{"policy":policy,"track":track(&selected)?,"query":selected["query"],
        "any_short":selected["any_short"]==true,"apply":apply,"interval_ms":300}}),75,active,
        |phone,kind,until|music_frame(phone,kind,until,active,&mut seen))?;
    selected["editor_screenshot"] = json!(path_for(phone, &result["editor_screenshot"], &seen)?);
    record.change(Some("music_selected"), json!({"music_selection":selected}))
}

fn preference(record: &Record<'_>) -> Result<Value> {
    let mut selected = Value::Null;
    let mut newest = String::new();
    for entry in record.states.entries()? {
        let name = entry?.file_name();
        let Some(name) = name
            .to_str()
            .filter(|name| name.strip_suffix(".json").is_some_and(super::super::run_id))
        else {
            continue;
        };
        let prior = super::read(record.states, name, Value::Null)?;
        if prior["status"] != "verified"
            || ["music", "music_artist", "music_version", "music_fallback"]
                .into_iter()
                .any(|key| prior[key] != record.state[key])
        {
            continue;
        }
        let choice = &prior["music_selection"];
        let Ok(identity) = track(choice) else {
            continue;
        };
        let time = prior["history"]
            .as_array()
            .and_then(|history| history.last())
            .and_then(|last| last["time"].as_str());
        if time.is_some_and(|time| time >= newest.as_str()) {
            newest = time.unwrap_or_default().to_owned();
            selected =
                json!({"track":identity,"receipt":record.path.join(name),"query":choice["query"]});
        }
    }
    Ok(selected)
}

fn track(receipt: &Value) -> Result<Value> {
    if !receipt["name"].is_string()
        || !receipt["artist"].is_string()
        || !receipt["seconds"].is_u64()
        || !receipt["query"].is_string()
    {
        return Err("原音乐卡片回执缺失".into());
    }
    Ok(
        json!({"name":receipt["name"],"artist":receipt["artist"],"seconds":receipt["seconds"],
        "card_title":receipt["card_title"].as_str().or_else(||receipt["name"].as_str()),"credited_original":receipt["credited_original"]==true}),
    )
}

fn music_frame(
    phone: &mut Phone,
    kind: &str,
    until: Instant,
    active: &impl Fn() -> Result<()>,
    seen: &mut HashSet<String>,
) -> Result<Value> {
    if kind != "screen" {
        return Err("音乐页面回执与原草稿状态不符".into());
    }
    let frame = read(phone, until, active)?;
    let accepted = [
        "选择音乐",
        "选音乐",
        "添加音乐",
        "音乐",
        "搜索歌名",
        "搜索音乐",
        "搜索",
        "删除",
        "下一步",
        "发布",
        "所有照片",
        "文字",
        "贴纸",
        "裁剪",
        "编辑",
        "剪辑",
        "滤镜",
        "使用",
        "加载中",
        "正在加载",
        "正在搜索",
        "没有更多了",
        "没有更多音乐",
        "已全部展示",
        "暂无搜索结果",
        "未找到相关音乐",
        "没有找到相关音乐",
    ];
    let mut nodes = Vec::new();
    for node in &frame.nodes {
        let text = node.text.trim();
        if matches!(text, "搜索失败" | "音乐搜索失败" | "网络异常" | "加载失败") {
            return Err("音乐页面返回加载错误".into());
        }
        let result_row = (351..2390).contains(&node.y)
            && (node.x > 240
                || text.split_once([':', '：']).is_some_and(|(minutes, _)| {
                    (1..=3).contains(&minutes.len())
                        && minutes.bytes().all(|byte| byte.is_ascii_digit())
                }));
        if node.y < 500 || node.focused == Some(true) || accepted.contains(&text) || result_row {
            let value = json!({"text":text,"x":node.x,"y":node.y,"bounds":node.bounds,"editable":node.editable,
                "focused":node.focused==Some(true),"actual_text":node.actual_text,"input_hint":node.input_hint});
            if !nodes.contains(&value) {
                nodes.push(value);
            }
        }
    }
    if nodes.len() > 90 {
        return Err("音乐页面回执过多，无法确认原卡片".into());
    }
    seen.insert(frame.shot.clone());
    Ok(json!({"nodes":nodes,"shot":frame.shot,"foreground":true,"expires_at_ns":frame.expires}))
}

pub(super) fn fill(
    phone: &mut Phone,
    record: &mut Record<'_>,
    verify: bool,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let song = song(&record.state).to_owned();
    let truncated = record.state["replace_truncated_title"]
        .as_bool()
        .filter(|flag| *flag)
        .and_then(|_| record.state["title_requested"].as_str())
        .map(|title| title.chars().take(20).collect::<String>());
    let settings = json!({"title":record.state["title"],"tags":record.state["tags"],"song":song,
        "truncated_title":truncated,"enter_form":record.state["status"]=="music_selected","verify_only":verify,"interval_ms":300});
    phone.action(
        json!({"kind":"fill_draft","fill":settings}),
        75,
        active,
        |phone, kind, until| {
            let frame = match kind {
                "reserve" if !verify && record.state["status"] == "music_selected" => {
                    record.change(Some("filling"), json!({}))?;
                    return Ok(json!(true));
                }
                "screen" => read(phone, until, active)?,
                "form" if !verify && record.state["status"] == "filling" => {
                    wait(phone, "预览", 12, until, active)?
                }
                _ => return Err("填写页面与原草稿状态不符".into()),
            };
            fields(&frame, &song)
        },
    )?;
    if !verify {
        record.change(
            Some("filled_verified"),
            json!({"replace_truncated_title":null}),
        )?;
    }
    Ok(())
}

fn fields(frame: &Frame, song: &str) -> Result<Value> {
    let labels = [
        "预览",
        "下一步",
        "发布",
        "文字",
        "贴纸",
        "裁剪",
        "编辑",
        "剪辑",
        "滤镜",
    ];
    let mut controls = Vec::new();
    for node in &frame.nodes {
        let text = node.text.trim();
        let [left, top, right, bottom] = node.bounds;
        let focused = node.focused == Some(true);
        let wanted = node.editable && left <= 300 && right >= 290 && top <= 1290 && bottom >= 1100;
        if wanted
            || focused
            || labels.contains(&text)
            || (!song.is_empty() && text.contains(song) && top < 400)
        {
            let value = json!({"text":if node.editable{""}else{text},"bounds":node.bounds,"editable":node.editable,
                "focused":focused,"actual_text":node.actual_text});
            if !controls.contains(&value) {
                controls.push(value);
            }
        }
    }
    if controls.len() > 30 {
        return Err("草稿填写界面回执不唯一".into());
    }
    Ok(json!({"controls":controls,"expires_at_ns":frame.expires}))
}

pub(super) fn save(
    phone: &mut Phone,
    record: &mut Record<'_>,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let order = [
        "foreground",
        "foreground",
        "menu",
        "reserve",
        "foreground",
        "fresh_menu",
        "album",
        "saved",
        "foreground",
        "profile",
    ];
    let mut next = order.into_iter();
    phone.action(
        json!({"kind":"save_draft","interval_ms":300}),
        75,
        active,
        |phone, kind, until| {
            if next.next() != Some(kind) {
                return Err("本次存草稿步骤与原任务不符".into());
            }
            match kind {
                "foreground" => phone.foreground(until, active)?,
                "menu" | "fresh_menu" => {
                    let frame = if kind == "menu" {
                        wait(phone, "存草稿", 12, until, active)?
                    } else {
                        read(phone, until, active)?
                    };
                    let buttons: Vec<_> = frame
                        .nodes
                        .iter()
                        .filter(|node| node.text == "存草稿")
                        .map(|node| json!({"x":node.x,"y":node.y}))
                        .collect();
                    return if kind == "menu" {
                        Ok(json!(buttons))
                    } else {
                        Ok(json!({"buttons":buttons,"expires_at_ns":frame.expires}))
                    };
                }
                "reserve" if record.state["status"] == "filled_verified" => {
                    record.change(Some("save_requested"), json!({}))?
                }
                "album" => {
                    let frame = wait(phone, "相册", 20, until, active)?;
                    if frame.nodes.iter().any(|node| node.text == "存草稿") {
                        return Err("存稿弹窗仍在，保留结果待回查".into());
                    }
                }
                "saved" if record.state["status"] == "save_requested" => {
                    record.change(Some("saved_unverified"), json!({}))?
                }
                "profile" => {
                    wait(phone, account(&record.state)?, 12, until, active)?;
                }
                _ => return Err("本次保存状态与原草稿不符".into()),
            }
            Ok(json!(true))
        },
    )?;
    if record.state["status"] != "saved_unverified" {
        return Err("原草稿保存结果待回查".into());
    }
    Ok(())
}

pub(super) fn verify(
    phone: &mut Phone,
    record: &mut Record<'_>,
    recovering: bool,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    let started = Instant::now();
    let title = record.state["title"].clone();
    let song = song(&record.state).to_owned();
    let account = account(&record.state)?.to_owned();
    let count = record.state["images"]
        .as_array()
        .ok_or("原草稿图片清单缺失")?
        .len();
    let settings = json!({"account":account,"song":song,"title":title,"tags":record.state["tags"],"count":count,
        "recovering":recovering,"interval_ms":300});
    let mut seen = HashSet::new();
    let result=phone.action(json!({"kind":"verify_draft","verify":settings}),60,active,|phone,kind,until| {
        let began=crate::mobile_control::monotonic_ns()?;
        let frame=match kind {
            "reserve"=>{
                if record.state["verification_attempts"].as_u64().unwrap_or(0)>0 {return Err("原草稿已经开始过一次回查".into());}
                record.change(None,json!({"verification_attempts":1,"verification_started_at":stamp()?}))?;
                return Ok(json!(true));
            }
            "entry"=>return Ok(json!(match phone.activity(until,active)?.as_deref(){Some(CAMERA)=>"camera",Some(DRAFT_BOX)=>"draft_list",_=>"profile"})),
            "entry_list"|"entry_camera"|"listing"=>{
                let shot=phone.capture(until,active)?;
                expect_activity(phone,if kind=="entry_camera"{CAMERA}else{DRAFT_BOX},until,active)?;
                Frame{shot,expires:expiry(began)?,nodes:Vec::new()}
            }
            "profile"=>wait(phone,"我的订单",12,until,active)?,
            "form"=>wait(phone,"预览",12,until,active)?,
            "editor"|"preview"=>read(phone,until,active)?,
            _=>return Err("回查页面与原草稿任务不符".into()),
        };
        seen.insert(frame.shot.clone());
        let labels=["我的订单","草稿箱","预览","下一步","发布","文字","贴纸","裁剪","编辑","剪辑","滤镜","退出预览",
            "关闭预览","预览效果","返回编辑","发布设置","重试","加载中","正在加载","无法预览","网络异常"];
        let buttons=frame.labels(|node| !node.editable&&(labels.contains(&node.text.trim())||node.text.trim()==account
            ||(!song.is_empty()&&node.y<400&&node.text.contains(&song))||(node.x<400&&node.text.starts_with("草稿"))));
        if buttons.len()>24 {return Err("草稿回查页面回执冲突".into());}
        let fields=if kind=="form"{fields(&frame,&song)?}else{Value::Null};
        Ok(json!({"shot":frame.shot,"expires_at_ns":frame.expires,"buttons":buttons,"fields":fields,"foreground":true}))
    })?;
    if result["image_count"] != count
        || !result["editor_sha256"].as_str().is_some_and(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
    {
        return Err("缺少本次草稿图数或截图摘要".into());
    }
    let evidence = json!({"draft_count":null,"draft_list_screenshot":path_for(phone,&result["draft_list"],&seen)?,"image_count":count,
        "title":true,"tags":true,"published":false,"editor_screenshot":path_for(phone,&result["editor"],&seen)?,
        "text_screenshot":path_for(phone,&result["text"],&seen)?,"preview_screenshot":path_for(phone,&result["preview"],&seen)?,
        "editor_sha256":result["editor_sha256"],"music_credit_source":"selection_card_only","seconds":super::secs(started)});
    record.change(Some("content_verified"), json!({"verification":evidence}))?;
    let end = started + Duration::from_secs(60);
    for y in [205, 225, 225] {
        phone.tap(75, y, end, active)?;
    }
    Ok(())
}

fn account(state: &Value) -> Result<&str> {
    state["account"]
        .as_str()
        .filter(|account| !account.is_empty())
        .ok_or_else(|| "原草稿缺少账号".into())
}

fn song(state: &Value) -> &str {
    state["music_selection"]["name"]
        .as_str()
        .or_else(|| state["music"].as_str())
        .unwrap_or("")
}

fn optional(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

fn path_for(phone: &Phone, shot: &Value, seen: &HashSet<String>) -> Result<std::path::PathBuf> {
    let shot = shot
        .as_str()
        .filter(|shot| seen.contains(*shot))
        .ok_or("截图不属于本次原草稿")?;
    Ok(phone.path.join(shot))
}

fn expect_activity(
    phone: &mut Phone,
    expected: &str,
    until: Instant,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    if phone.activity(until, active)?.as_deref() != Some(expected) {
        return Err("手机未到预期抖音页面".into());
    }
    Ok(())
}
