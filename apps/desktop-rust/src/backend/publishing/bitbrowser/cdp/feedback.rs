use super::{creator::check_page, *};
use crate::backend::publishing::FeedbackBatch;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use time::{
    format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime,
    PrimitiveDateTime, UtcOffset,
};

const READ_CARDS: &str = r#"async () => {
  const text = document.body?.innerText || '';
  const total = text.match(/(?:^|\n)全部\s*(\d+)(?:\n|$)/)?.[1];
  if (total === undefined) return null;
  if (Number(total) === 0 && !/暂无笔记|还没有发布|暂无作品/.test(text)) return null;
  const cards = [...document.querySelectorAll('.note-card')];
  if (cards.length > 1000) throw Error('card limit');
  if (Number(total) > 0 && !cards.length) return null;
  const rows = await Promise.all(cards.map(async card => {
    const target = JSON.parse(card.getAttribute('data-impression') || 'null')?.noteTarget;
    const body = card.innerText;
    const items = [...card.querySelectorAll('.note-card__stat')];
    if (items.length > 20) throw Error('metric limit');
    const stats = await Promise.all(items.map(async item => {
      const svg = item.querySelector('svg'), span = item.querySelector('span');
      if (!svg || !span) throw Error('metric structure');
      const signature = JSON.stringify([...svg.children].map(node =>
        [node.tagName, ...['d','cx','cy','r','points'].map(key => node.getAttribute(key))]));
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
      const icon = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2,'0')).join('');
      return {icon,text:span.textContent};
    }));
    return {
      postId:target?.type === 'NoteTarget' ? target.value?.noteId : '',
      title:card.querySelector('.note-card__title')?.textContent,
      publishedAt:body.match(/(?:^|\n)(\d{4}-\d\d-\d\d \d\d:\d\d)(?:\n|$)/)?.[1],
      stats,status:/审核中/.test(body)?'审核中':/未通过/.test(body)?'未通过':'列表未标注',
      visibility:/仅自己可见/.test(body)?'仅自己可见':'列表未标注'
    };
  }));
  return {total:Number(total),rows};
}"#;

const SCROLL_LIST: &str = r#"() => {
  const card = document.querySelector('.note-card');
  for (let node = card?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) {
      node.scrollTo({top:node.scrollHeight,behavior:'instant'});
      return true;
    }
  }
  return false;
}"#;

pub(in crate::backend::publishing::bitbrowser) enum FeedbackError {
    Stopped(&'static str),
    Read(String),
}

impl From<String> for FeedbackError {
    fn from(message: String) -> Self {
        Self::Read(message)
    }
}

type ReadResult<T> = Result<T, FeedbackError>;
type List = BTreeMap<String, Row>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    total: usize,
    rows: Vec<Card>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    post_id: String,
    title: String,
    published_at: String,
    stats: Vec<Stat>,
    status: String,
    visibility: String,
}

#[derive(Deserialize)]
struct Stat {
    icon: String,
    text: String,
}

#[derive(PartialEq, Eq)]
struct PostIdentity {
    title: String,
    published_at: String,
    status: String,
    visibility: String,
}

struct Row {
    post: PostIdentity,
    data: Value,
}

fn metric_name(icon: &str) -> Option<&'static str> {
    Some(match icon {
        "bc96edddc9052d82c6f6f675b1e2f4a1832e84e21ad80805ab5bd34f5b7f3076" => "views",
        "bfa6b795e5d9adb4623fe90554ebb6f57586e7203aa3959db88e9290a845640e" => "comments",
        "fe89cf12713f3b4b22e7bed501ef0d0eaca5db4976bcf9a926caec78bd5a2421" => "likes",
        "5b211983e130908f616684b6b23c1f243b71304d771b19c99e6a537b0af822a6" => "saves",
        "780bcee11f33ac3dd75ba3f2b528631627e97f9ea7c952f5f618d6ce08c68398" => "shares",
        _ => return None,
    })
}

fn valid_metric(text: &str) -> bool {
    let unsigned = text
        .strip_suffix(['万', '亿', 'k', 'K', 'm', 'M'])
        .unwrap_or(text);
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let (integer, decimal) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if unsigned.contains('.') && !digits(decimal) {
        return false;
    }
    let mut groups = integer.split(',');
    let first = groups.next().unwrap_or_default();
    digits(first)
        && (!integer.contains(',')
            || first.len() <= 3 && groups.all(|group| group.len() == 3 && digits(group)))
}

fn rows(page: Page) -> Result<(usize, List, Vec<String>), String> {
    let total = page.total;
    if total > 1000 || page.rows.len() > total {
        return Err("小红书作品列表数量无法核对".into());
    }
    let mut result = BTreeMap::new();
    let mut order = Vec::new();
    for card in page.rows {
        let id = card.post_id;
        if !valid_uid(&id)
            || result.contains_key(&id)
            || card.title.trim().is_empty()
            || card.title.encode_utf16().count() > 500
            || !matches!(card.status.as_str(), "审核中" | "未通过" | "列表未标注")
            || !matches!(card.visibility.as_str(), "仅自己可见" | "列表未标注")
            || card.stats.is_empty()
            || card.stats.len() > 20
        {
            return Err("小红书作品编号、标题、状态或可见性无法核对".into());
        }
        let published_at = PrimitiveDateTime::parse(
            &card.published_at,
            format_description!("[year]-[month]-[day] [hour]:[minute]"),
        )
        .map_err(|_| "小红书作品发布时间无法核对")?
        .assume_offset(UtcOffset::from_hms(8, 0, 0).expect("UTC+8 is valid"))
        .to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .map_err(|_| "小红书作品发布时间无法核对")?;
        let post = PostIdentity {
            title: card.title,
            published_at,
            status: card.status,
            visibility: card.visibility,
        };
        let mut data = json!({"postId":id, "title":post.title, "published_at":post.published_at,
            "url":format!("https://www.xiaohongshu.com/explore/{id}"),
            "platformStatus":post.status, "visibility":post.visibility,
            "views":null,"comments":null,"likes":null,"saves":null,"shares":null});
        let mut seen = HashSet::new();
        for stat in card.stats {
            let name = metric_name(&stat.icon).ok_or("小红书指标图标无法核对")?;
            let value = stat.text.trim();
            let missing = matches!(value, "-" | "--" | "暂无");
            if !seen.insert(name) || (!missing && (value.len() > 48 || !valid_metric(value))) {
                return Err("小红书指标重复或数字格式无法核对".into());
            }
            data[name] = json!((!missing).then_some(value));
        }
        order.push(id.clone());
        result.insert(id, Row { post, data });
    }
    Ok((total, result, order))
}

fn read_step(
    browser: &mut Browser,
    page: &CreatorPage,
    account: &str,
    action: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> ReadResult<Value> {
    guard()?;
    check_page(browser, page)?;
    let expression = format!(
        r#"(async()=>{{
            const before=({ACCOUNT});
            if (location.pathname !== '/new/note-manager' || before.state !== 'identified' || before.id !== {account}) return {{identity:before}};
            const value=await ({action})();
            return {{identity:({ACCOUNT}),value}};
        }})()"#,
        account = json!(account)
    );
    let reply = browser.command(
        "Runtime.evaluate",
        json!({"expression":expression,
        "returnByValue":true,"awaitPromise":true}),
        Some(&page.session),
    )?;
    guard()?;
    check_page(browser, page)?;
    if !reply["exceptionDetails"].is_null() {
        return Err(FeedbackError::Read(
            "小红书作品列表格式已变化，原数据保留".into(),
        ));
    }
    let state = &reply["result"]["value"];
    let identity = &state["identity"];
    match identity["state"].as_str() {
        Some("identified") if identity["id"] == account => Ok(state["value"].clone()),
        Some("waiting") => Ok(Value::Null),
        Some("challenge") => Err(FeedbackError::Stopped("小红书要求安全验证")),
        Some("restricted") => Err(FeedbackError::Stopped("小红书页面显示账号受限")),
        Some("login") => Err(FeedbackError::Stopped("小红书登录已失效，请核对原账号")),
        _ => Err(FeedbackError::Stopped("创作者页面账号与原绑定不一致")),
    }
}

fn read_list(
    browser: &mut Browser,
    target: &str,
    account: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> ReadResult<(List, u32)> {
    let page = match verify_page(browser, target, account, guard)? {
        AccountStatus::Matched(page) => page,
        AccountStatus::Stopped(reason) => return Err(FeedbackError::Stopped(reason)),
    };
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut loaded = BTreeMap::new();
    let mut total = None;
    let mut previous = Vec::new();
    for pass in 1..=101 {
        let until = deadline.min(Instant::now() + COMMAND_TIMEOUT);
        let (count, batch, order) = loop {
            let value = read_step(browser, &page, account, READ_CARDS, guard)?;
            if !value.is_null() {
                let batch = rows(
                    serde_json::from_value(value)
                        .map_err(|_| "小红书作品列表结构无法核对".to_owned())?,
                )?;
                if batch.2 != previous || pass == 1 {
                    break batch;
                }
            }
            if Instant::now() >= until {
                return Err(FeedbackError::Read("创作者列表尚未读全，原数据保留".into()));
            }
            std::thread::sleep(Duration::from_millis(220));
        };
        if total.replace(count).is_some_and(|initial| initial != count) {
            return Err(FeedbackError::Read("小红书作品总数在读取期间变化".into()));
        }
        for (id, row) in &batch {
            if loaded
                .get(id)
                .is_some_and(|existing: &Row| existing.post != row.post)
            {
                return Err(FeedbackError::Read("小红书作品在读取期间变化".into()));
            }
        }
        loaded.extend(batch);
        if loaded.len() == count {
            return Ok((loaded, pass));
        }
        if loaded.len() > count
            || Instant::now() >= deadline
            || pass == 101
            || read_step(browser, &page, account, SCROLL_LIST, guard)? != true
        {
            break;
        }
        previous = order;
    }
    Err(FeedbackError::Read("创作者列表尚未读全，原数据保留".into()))
}

fn compare_and_format(first: List, second: List, passes: u32) -> Result<FeedbackBatch, String> {
    if !first
        .iter()
        .map(|(id, row)| (id, &row.post))
        .eq(second.iter().map(|(id, row)| (id, &row.post)))
    {
        return Err("小红书作品集合在两次读取期间变化，原数据保留".into());
    }
    let count = second.len();
    let records: Vec<Value> = second.into_values().map(|row| row.data).collect();
    let text = serde_json::to_string(&records).map_err(|_| "小红书作品数据无法保存")?;
    if text.len() > 2_000_000 {
        return Err("比特数据超过单次大小限制，原数据保留".into());
    }
    let observed_at = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| "采集时间不可用")?;
    Ok(FeedbackBatch { text, observed_at, file_name:"比特-小红书作品累计.json".into(),
        coverage:format!("创作者中心全部列表当前 {count} 篇，{passes} 次列表读取。含私密及待审核等列表作品，仅保存已显示的累计指标。"),
        updates:HashMap::new() })
}

pub(in crate::backend::publishing::bitbrowser) fn read_feedback(
    endpoint: &Url,
    account: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> ReadResult<FeedbackBatch> {
    if !valid_uid(account) {
        return Err(FeedbackError::Read("原绑定缺少有效的小红书账号 UID".into()));
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 4 * 1024 * 1024)?;
    let target = create_owned_page(&mut browser, guard, true)?;
    let result = (|| {
        let (first, a) = read_list(&mut browser, &target, account, guard)?;
        let (second, b) = read_list(&mut browser, &target, account, guard)?;
        Ok(compare_and_format(first, second, a + b)?)
    })();
    if matches!(result, Err(FeedbackError::Stopped(_))) {
        return result;
    }
    let close = close_owned_page(&mut browser, &target, guard);
    result.and_then(|batch| {
        close?;
        Ok(batch)
    })
}

#[cfg(test)]
#[test]
fn bitbrowser_feedback_checks_glyphs_and_the_complete_post_set() {
    let glyph = "fe89cf12713f3b4b22e7bed501ef0d0eaca5db4976bcf9a926caec78bd5a2421";
    let card = |id: char, icon: &str, text: &str| -> Page {
        serde_json::from_value(json!({"total":1,"rows":[{
            "postId":id.to_string().repeat(24), "title":"隔离作品","publishedAt":"2025-11-18 09:15",
            "stats":[{"icon":icon,"text":text}],"status":"列表未标注","visibility":"仅自己可见"
        }]}))
        .unwrap()
    };
    assert!(rows(card('a', "other", "1")).is_err());
    assert!(rows(card('a', glyph, "1,20")).is_err());
    let (_, first, _) = rows(card('a', glyph, "0")).unwrap();
    let (_, wrong, _) = rows(card('b', glyph, "1")).unwrap();
    assert!(compare_and_format(first, wrong, 2).is_err());
    let (_, first, _) = rows(card('a', glyph, "0")).unwrap();
    let (_, second, _) = rows(card('a', glyph, "1.2万")).unwrap();
    let data: Value =
        serde_json::from_str(&compare_and_format(first, second, 2).unwrap().text).unwrap();
    assert_eq!(data[0]["likes"], "1.2万");
    assert_eq!(data[0]["published_at"], "2025-11-18T01:15:00Z");
    assert!(data[0]["views"].is_null());
}
