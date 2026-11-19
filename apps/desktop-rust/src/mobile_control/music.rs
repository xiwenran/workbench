use super::{
    monotonic_ns,
    save::{acknowledged, pause, relay},
    Action, Controller, HEIGHT, WIDTH,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    error::Error,
    io::{BufRead, Write},
    time::{Duration, Instant},
};
mod catalog;
use catalog::{
    artist_matches, cards, choose, duration, name_matches, normalized, same, Candidate, Card, Track,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    policy: Policy,
    preferred: Option<Preference>,
    enter: bool,
    interval_ms: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UseInput {
    policy: Policy,
    track: Track,
    query: String,
    any_short: bool,
    apply: bool,
    interval_ms: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    name: String,
    artist: Option<String>,
    version: Option<String>,
    fallback: Fallback,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preference {
    track: Track,
    receipt: String,
    query: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Fallback {
    Stop,
    Shortest,
    ShortestAny,
}

impl Fallback {
    fn permitted(self) -> bool {
        self != Self::Stop
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    text: String,
    x: u16,
    y: u16,
    bounds: [u16; 4],
    editable: bool,
    focused: bool,
    actual_text: Option<String>,
    input_hint: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    nodes: Vec<Node>,
    shot: String,
    foreground: bool,
    expires_at_ns: u64,
}

impl Policy {
    fn queries(&self, preferred: Option<&Preference>) -> Result<Vec<String>> {
        let valid = |fragment: &str| {
            !fragment.trim().is_empty()
                && fragment.len() <= 400
                && !fragment.chars().any(char::is_control)
        };
        if !valid(&self.name)
            || self.artist.as_deref().is_some_and(|a| !valid(a))
            || self.version.as_deref().is_some_and(|v| !valid(v))
        {
            return Err("本次音乐条件有误".into());
        }
        let build = |artist| {
            [Some(self.name.as_str()), artist, self.version.as_deref()]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let mut values = vec![build(self.artist.as_deref())];
        if self.fallback.permitted() && self.artist.is_some() {
            values.push(build(None));
        }
        if self.fallback == Fallback::ShortestAny && !values.iter().any(|query| query == "纯音乐")
        {
            values.push("纯音乐".into());
        }
        if let Some(preferred) = preferred {
            if let Some(index) = values.iter().position(|query| query == &preferred.query) {
                let reuse = values.remove(index);
                values.insert(0, reuse);
            }
        }
        Ok(values)
    }

    fn cards(&self, page: &Page, query: &str) -> Vec<Card> {
        let any_short = query == "纯音乐" && self.fallback == Fallback::ShortestAny;
        cards(
            &page.nodes,
            (!any_short).then_some(self.name.as_str()),
            self.version.as_deref().filter(|_| !any_short),
        )
        .into_iter()
        .filter(|card| self.fallback != Fallback::ShortestAny || card.track.seconds <= 60)
        .collect()
    }
}

pub(super) fn find(
    controller: &mut Controller,
    requests: &mut impl BufRead,
    replies: &mut impl Write,
    id: u32,
    deadline: Instant,
    settings: Input,
) -> Result<Value> {
    let mut request = relay(requests, replies, id, deadline);
    let mut send = sender(controller, deadline, settings.interval_ms)?;
    let mut sleep = |duration| pause(deadline, duration);
    let mut page = frame(&mut request)?;
    let queries = settings.policy.queries(settings.preferred.as_ref())?;
    if settings.enter {
        acknowledged(request("reserve_search")?)?;
        page = frame(&mut request)?;
    }
    if edit(&page).is_err() {
        if !page.nodes.iter().any(|node| node.text == "搜索歌名") {
            if !editor(&page) {
                return Err("当前页面不是原草稿的配乐入口".into());
            }
            let button = unique(&page, |node| {
                node.y < 400 && matches!(node.text.as_str(), "选择音乐" | "添加音乐" | "选音乐")
            })?;
            tap(&mut send, &page, button.x, button.y)?;
            page = wait(&mut request, &mut sleep, |page| {
                page.nodes.iter().any(|node| node.text == "搜索歌名")
            })?;
        }
        let button = unique(&page, |node| node.y < 500 && node.text == "搜索歌名")?;
        tap(&mut send, &page, button.x, button.y)?;
        page = wait(&mut request, &mut sleep, |page| edit(page).is_ok())?;
    }
    let mut rows = Vec::new();
    let pages = if settings.policy.fallback.permitted() {
        1
    } else {
        3
    };
    let mut chosen = None;
    let mut active_query = "";
    for (index, query) in queries.iter().enumerate() {
        active_query = query;
        page = research(&mut request, &mut send, &mut sleep, page, query)?;
        for number in 0..pages {
            rows.extend(
                settings
                    .policy
                    .cards(&page, query)
                    .into_iter()
                    .map(|card| Candidate {
                        track: card.track,
                        query: query.clone(),
                        page: number,
                        any_short: query == "纯音乐"
                            && settings.policy.fallback == Fallback::ShortestAny,
                    }),
            );
            if let Ok(Some((candidate, fallback, true))) = lookup(&settings, &rows) {
                if candidate.query == *query && candidate.page == number {
                    chosen = Some((candidate.clone(), fallback, true));
                    break;
                }
            }
            if number + 1 < pages && has_cards(&page) {
                let Some(next) = advance(&mut request, &mut send, &mut sleep, &page, query)? else {
                    break;
                };
                page = next;
            }
        }
        if chosen.is_some() {
            break;
        }
        if let Some((candidate, fallback, reused)) = lookup(&settings, &rows)? {
            if !fallback
                || settings.policy.fallback == Fallback::ShortestAny
                || index > 0
                || index + 1 == queries.len()
            {
                chosen = Some((candidate.clone(), fallback, reused));
                break;
            }
        }
    }
    let (candidate, fallback, reused) = chosen.ok_or("未找到符合本次音乐条件的可用结果")?;
    if candidate.query != active_query
        || locate(&settings.policy, &page, &candidate.query, &candidate.track)?.is_none()
    {
        page = research(&mut request, &mut send, &mut sleep, page, &candidate.query)?;
        for _ in 0..2 {
            if locate(&settings.policy, &page, &candidate.query, &candidate.track)?.is_some() {
                break;
            }
            let Some(next) = advance(&mut request, &mut send, &mut sleep, &page, &candidate.query)?
            else {
                break;
            };
            page = next;
        }
    }
    let card = locate(&settings.policy, &page, &candidate.query, &candidate.track)?
        .ok_or("目标音乐未在当前页面唯一定位")?;
    let mut value = json!({"name":card.track.name,"artist":card.track.artist,"seconds":card.track.seconds,
        "card_title":card.track.card_title,"credited_original":card.track.credited_original,"query":candidate.query,
        "page":candidate.page,"any_short":candidate.any_short,"fallback":fallback,"screenshot":page.shot});
    if let Some(preferred) = settings.preferred.filter(|_| reused) {
        value["reused_receipt"] = json!(preferred.receipt);
    }
    Ok(value)
}

pub(super) fn apply(
    controller: &mut Controller,
    requests: &mut impl BufRead,
    replies: &mut impl Write,
    id: u32,
    deadline: Instant,
    settings: UseInput,
) -> Result<Value> {
    if !settings.policy.queries(None)?.contains(&settings.query)
        || settings.any_short
            != (settings.query == "纯音乐" && settings.policy.fallback == Fallback::ShortestAny)
        || (!settings.any_short && !name_matches(&settings.track.name, &settings.policy.name))
        || (!settings.any_short
            && settings.policy.version.as_deref().is_some_and(|version| {
                !normalized(&settings.track.name).contains(&normalized(version))
            }))
        || (settings.policy.fallback == Fallback::ShortestAny && settings.track.seconds > 60)
        || (!settings.policy.fallback.permitted()
            && settings.policy.artist.as_deref().is_some_and(|artist| {
                !artist_matches(
                    &settings.track.artist,
                    artist,
                    settings.policy.version.as_deref(),
                )
            }))
    {
        return Err("原音乐回执与本次条件不符".into());
    }
    let mut request = relay(requests, replies, id, deadline);
    let mut send = sender(controller, deadline, settings.interval_ms)?;
    let mut sleep = |duration| pause(deadline, duration);
    if settings.apply {
        let mut page = frame(&mut request)?;
        let target = locate(&settings.policy, &page, &settings.query, &settings.track)?
            .ok_or("原音乐候选已变化")?;
        if use_button(&page, &target)?.is_none() {
            tap(&mut send, &page, target.x, target.y)?;
        }
        let mut clicked = false;
        for _ in 0..12 {
            page = frame(&mut request)?;
            let target = locate(&settings.policy, &page, &settings.query, &settings.track)?
                .ok_or("原音乐卡片已变化")?;
            if let Some(button) = use_button(&page, &target)? {
                tap(&mut send, &page, button.x, button.y)?;
                clicked = true;
                break;
            }
            sleep(Duration::from_millis(350))?;
        }
        if !clicked {
            return Err("原音乐卡片内未显示使用按钮".into());
        }
        sleep(Duration::from_secs(2))?;
    }
    let page = wait(&mut request, &mut sleep, |page| {
        shown_track(
            page,
            &settings.track,
            settings.policy.version.as_deref(),
            !settings.apply,
        )
    })?;
    Ok(json!({"editor_screenshot":page.shot}))
}

fn shown_track(page: &Page, track: &Track, version: Option<&str>, recovering: bool) -> bool {
    editor(page)
        && page
            .nodes
            .iter()
            .any(|node| (140..=350).contains(&node.y) && name_matches(&node.text, &track.name))
        && (if track.artist.is_empty() {
            !recovering
        } else {
            page.nodes.iter().any(|node| {
                (140..=350).contains(&node.y) && artist_matches(&node.text, &track.artist, version)
            })
        })
}

fn sender(
    controller: &mut Controller,
    deadline: Instant,
    interval_ms: u16,
) -> Result<impl FnMut(Action, u64) -> Result<()> + '_> {
    if interval_ms > 2000 {
        return Err("手机音乐操作间隔无效".into());
    }
    Ok(move |action: Action, expiry: u64| {
        let base = Instant::now();
        let remaining = expiry
            .checked_sub(monotonic_ns()?)
            .filter(|value| (1..=500_000_000).contains(value))
            .ok_or("音乐页面证据已过期，停止输入")?;
        let move_ui = matches!(&action, Action::Tap { .. } | Action::Swipe { .. });
        // A swipe may outlast the screenshot lease; its first touch must be current.
        if move_ui && matches!(&action, Action::Swipe { .. }) {
            if Instant::now() >= base + Duration::from_nanos(remaining) {
                return Err("音乐页面证据已过期".into());
            }
            controller.issue(action, deadline)?;
        } else {
            controller.issue(action, deadline.min(base + Duration::from_nanos(remaining)))?;
        }
        if move_ui {
            pause(deadline, Duration::from_millis(u64::from(interval_ms)))?;
        }
        Ok(())
    })
}

fn lookup<'a>(
    settings: &Input,
    rows: &'a [Candidate],
) -> Result<Option<(&'a Candidate, bool, bool)>> {
    choose(
        rows,
        &settings.policy.name,
        settings.policy.artist.as_deref(),
        settings.policy.version.as_deref(),
        settings.policy.fallback,
        settings.preferred.as_ref(),
    )
    .map_err(Into::into)
}

fn frame(request: &mut impl FnMut(&'static str) -> Result<Value>) -> Result<Page> {
    let page: Page = serde_json::from_value(request("screen")?)?;
    if !page.foreground || page.nodes.len() > 90 {
        return Err("手机音乐页面证据无效".into());
    }
    Ok(page)
}

fn wait(
    request: &mut impl FnMut(&'static str) -> Result<Value>,
    sleep: &mut impl FnMut(Duration) -> Result<()>,
    accept: impl Fn(&Page) -> bool,
) -> Result<Page> {
    let deadline = Instant::now() + Duration::from_secs(10);
    for _ in 0..25 {
        let page = frame(request)?;
        if accept(&page) {
            return Ok(page);
        }
        if Instant::now() >= deadline {
            break;
        }
        sleep(Duration::from_millis(350))?;
    }
    Err("音乐页面尚未回读到本次证据，停止继续".into())
}

fn editor(page: &Page) -> bool {
    page.nodes
        .iter()
        .any(|node| node.text == "下一步" && node.y > 2200)
        && page.nodes.iter().any(|node| {
            matches!(
                node.text.as_str(),
                "文字" | "贴纸" | "裁剪" | "编辑" | "剪辑" | "滤镜"
            )
        })
        && !page
            .nodes
            .iter()
            .any(|node| matches!(node.text.as_str(), "发布" | "所有照片"))
}

fn unique(page: &Page, test: impl Fn(&Node) -> bool) -> Result<&Node> {
    let mut matches = page.nodes.iter().filter(|node| test(node));
    let first = matches.next().ok_or("未确认音乐页面中的本次控件")?;
    if matches.next().is_some() || first.x >= WIDTH || first.y >= HEIGHT {
        return Err("音乐页面控件不唯一".into());
    }
    Ok(first)
}

fn edit(page: &Page) -> Result<&Node> {
    let title = page.nodes.iter().any(|node| {
        !node.editable
            && node.y < 400
            && matches!(node.text.as_str(), "音乐" | "搜索音乐" | "搜索歌名")
    });
    unique(page, |node| {
        node.editable
            && node.y < 400
            && (title
                || node
                    .input_hint
                    .as_deref()
                    .is_some_and(|hint| matches!(hint, "搜索音乐" | "搜索歌名"))
                || matches!(node.text.as_str(), "搜索音乐" | "搜索歌名"))
    })
}

fn value(page: &Page) -> Result<&str> {
    edit(page)?
        .actual_text
        .as_deref()
        .ok_or_else(|| "音乐搜索框实际内容无法读取".into())
}

fn focus(page: &Page, expected: &str) -> Result<()> {
    let field = edit(page)?;
    if !field.focused
        || value(page)? != expected
        || page
            .nodes
            .iter()
            .filter(|node| node.editable && node.focused)
            .count()
            != 1
    {
        return Err("音乐搜索框焦点或内容已变化".into());
    }
    Ok(())
}

fn tap(
    send: &mut impl FnMut(Action, u64) -> Result<()>,
    page: &Page,
    x: u16,
    y: u16,
) -> Result<()> {
    send(Action::Tap { x, y }, page.expires_at_ns)
}

fn research(
    request: &mut impl FnMut(&'static str) -> Result<Value>,
    send: &mut impl FnMut(Action, u64) -> Result<()>,
    sleep: &mut impl FnMut(Duration) -> Result<()>,
    mut page: Page,
    query: &str,
) -> Result<Page> {
    let prior = result_key(&page);
    let field = edit(&page)?;
    tap(send, &page, field.x, field.y)?;
    page = wait(request, sleep, |page| {
        edit(page).is_ok_and(|field| field.focused)
    })?;
    if value(&page)? != query {
        if !value(&page)?.is_empty() {
            let clear = unique(&page, |node| node.y < 400 && node.text == "删除")?;
            tap(send, &page, clear.x, clear.y)?;
            page = frame(request)?;
        }
        let field = edit(&page)?;
        if !field.focused {
            tap(send, &page, field.x, field.y)?;
            page = frame(request)?;
        }
        focus(&page, "")?;
        send(Action::Clipboard { text: query.into() }, page.expires_at_ns)?;
        sleep(Duration::from_millis(200))?;
        page = frame(request)?;
        focus(&page, "")?;
        send(
            Action::Key {
                key: 25,
                modifiers: 1,
            },
            page.expires_at_ns,
        )?;
        sleep(Duration::from_millis(200))?;
        page = frame(request)?;
    }
    focus(&page, query)?;
    let submit = unique(&page, |node| node.y < 400 && node.text == "搜索")?;
    tap(send, &page, submit.x, submit.y)?;
    sleep(Duration::from_millis(450))?;
    results(request, sleep, query, prior, false)?.ok_or_else(|| "未取得本次音乐搜索结果".into())
}

fn has_cards(page: &Page) -> bool {
    page.nodes
        .iter()
        .any(|node| (351..2350).contains(&node.y) && duration(&node.text).is_some())
}

#[derive(PartialEq, Eq)]
enum Results {
    Empty,
    Cards(Vec<(String, String, u32, String)>),
}

fn result_key(page: &Page) -> Option<Results> {
    if page
        .nodes
        .iter()
        .any(|node| matches!(node.text.as_str(), "加载中" | "正在加载" | "正在搜索"))
    {
        return None;
    }
    let content: Vec<_> = cards(&page.nodes, None, None)
        .into_iter()
        .map(|card| {
            (
                normalized(&card.track.name),
                normalized(&card.track.artist),
                card.track.seconds,
                normalized(&card.track.card_title),
            )
        })
        .collect();
    if !content.is_empty() {
        return Some(Results::Cards(content));
    }
    page.nodes
        .iter()
        .any(|node| {
            ["暂无搜索结果", "未找到相关音乐", "没有找到相关音乐"]
                .iter()
                .any(|text| node.text.contains(text))
        })
        .then_some(Results::Empty)
}

fn end_of_list(page: &Page) -> bool {
    page.nodes.iter().any(|node| {
        node.y > 500
            && matches!(
                node.text.as_str(),
                "没有更多了" | "没有更多音乐" | "已全部展示"
            )
    })
}

fn advance(
    request: &mut impl FnMut(&'static str) -> Result<Value>,
    send: &mut impl FnMut(Action, u64) -> Result<()>,
    sleep: &mut impl FnMut(Duration) -> Result<()>,
    page: &Page,
    query: &str,
) -> Result<Option<Page>> {
    let previous = result_key(page);
    if !matches!(&previous, Some(Results::Cards(_))) || end_of_list(page) {
        return Ok(None);
    }
    send(
        Action::Swipe {
            x1: 800,
            y1: 2200,
            x2: 800,
            y2: 1050,
            duration_ms: 650,
        },
        page.expires_at_ns,
    )?;
    results(request, sleep, query, previous, true)
}

fn results(
    request: &mut impl FnMut(&'static str) -> Result<Value>,
    sleep: &mut impl FnMut(Duration) -> Result<()>,
    query: &str,
    previous: Option<Results>,
    paging: bool,
) -> Result<Option<Page>> {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut transitioned = false;
    for _ in 0..25 {
        let page = frame(request)?;
        if value(&page).is_ok_and(|value| value == query) {
            match result_key(&page) {
                Some(key)
                    if (paging
                        && !matches!(key, Results::Empty)
                        && Some(&key) != previous.as_ref())
                        || (!paging && (Some(&key) != previous.as_ref() || transitioned)) =>
                {
                    return Ok(Some(page))
                }
                Some(Results::Cards(_)) if paging && end_of_list(&page) => return Ok(None),
                None => transitioned = true,
                _ => {}
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        sleep(Duration::from_millis(350))?;
    }
    Err("音乐结果仍是旧页面或加载未完成，保留原任务".into())
}

fn locate(policy: &Policy, page: &Page, query: &str, track: &Track) -> Result<Option<Card>> {
    if value(page)? != query {
        return Err("音乐搜索结果并非本次搜索词".into());
    }
    if !matches!(result_key(page), Some(Results::Cards(_))) {
        return Ok(None);
    }
    let items = policy.cards(page, query);
    let mut matched = items.into_iter().filter(|card| same(&card.track, track));
    let found = matched.next();
    if matched.next().is_some() {
        return Err("当前存在多个相同音乐卡片，保留待核对".into());
    }
    Ok(found)
}

fn use_button<'a>(page: &'a Page, target: &Card) -> Result<Option<&'a Node>> {
    let mut matched = page.nodes.iter().filter(|node| {
        node.text == "使用"
            && target.lower < node.y
            && node.y < target.upper
            && node.bounds[2].saturating_sub(node.bounds[0]) > 30
    });
    let found = matched.next();
    if matched.next().is_some() {
        return Err("原音乐卡片内的使用按钮不唯一".into());
    }
    Ok(found)
}

#[cfg(test)]
#[test]
fn mobile_music_rejects_stale_search_and_wrong_editor_credits() {
    use std::collections::VecDeque;
    let node = |text: &str, x: u16, y: u16, editable: bool| {
        json!({"text":text,"x":x,"y":y,
        "bounds":[x-10,y-10,x+10,y+10],"editable":editable,"focused":editable,
        "actual_text":editable.then_some(text),"input_hint":editable.then_some("搜索音乐")})
    };
    let screen = |shot: &str, nodes: Vec<Value>| json!({"shot":shot,"nodes":nodes,"foreground":true,"expires_at_ns":99});
    let results_screen = |shot: &str, name: &str| {
        screen(
            shot,
            vec![
                node("纯音乐", 550, 280, true),
                node(name, 550, 460, false),
                node("原作者", 550, 490, false),
                node("0:30", 500, 550, false),
            ],
        )
    };
    let old = results_screen("old", "上一次的歌曲");
    let prior = result_key(&serde_json::from_value(old.clone()).unwrap());
    let mut frames = VecDeque::from([old, results_screen("new", "新的纯音乐结果")]);
    let fresh = results(
        &mut |_| Ok(frames.pop_front().unwrap()),
        &mut |_| Ok(()),
        "纯音乐",
        prior,
        false,
    )
    .unwrap()
    .unwrap();
    assert_eq!(fresh.shot, "new");
    let track = Track {
        name: "原曲".into(),
        artist: "小田".into(),
        seconds: 39,
        card_title: "原曲".into(),
        credited_original: false,
    };
    let editor = |credit: &str| {
        serde_json::from_value(screen(
            "editor",
            vec![
                node("原曲", 650, 200, false),
                node(credit, 650, 245, false),
                node("贴纸", 600, 1400, false),
                node("下一步", 920, 2500, false),
            ],
        ))
        .unwrap()
    };
    assert!(!shown_track(&editor("小田音乐社"), &track, None, false));
    assert!(shown_track(&editor("小田"), &track, None, false));
    assert!(shown_track(&editor("小田"), &track, None, true));
}
