use super::{Fallback, Node, Preference};
use icu_casemap::CaseMapper;
use icu_normalizer::ComposingNormalizer;
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Track {
    pub(super) name: String,
    pub(super) artist: String,
    pub(super) seconds: u32,
    pub(super) card_title: String,
    pub(super) credited_original: bool,
}

pub(super) struct Card {
    pub(super) track: Track,
    pub(super) x: u16,
    pub(super) y: u16,
    pub(super) lower: u16,
    pub(super) upper: u16,
}

#[derive(Clone)]
pub(super) struct Candidate {
    pub(super) track: Track,
    pub(super) query: String,
    pub(super) page: u8,
    pub(super) any_short: bool,
}

pub(super) fn normalized(value: &str) -> String {
    let text = ComposingNormalizer::new_nfkc().normalize(value);
    CaseMapper::new()
        .fold_string(&text)
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect()
}

pub(super) fn name_matches(text: &str, name: &str) -> bool {
    let text = normalized(text);
    let name = normalized(name);
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    !name.is_empty()
        && text.match_indices(&name).any(|(start, matches)| {
            !text[..start].chars().next_back().is_some_and(word)
                && !text[start + matches.len()..]
                    .chars()
                    .next()
                    .is_some_and(word)
        })
}

pub(super) fn duration(text: &str) -> Option<u32> {
    let (minutes, rest) = text.split_once([':', '：'])?;
    if !(1..=3).contains(&minutes.len()) || !minutes.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let (seconds, suffix) = rest.split_at_checked(2)?;
    if !seconds.bytes().all(|byte| byte.is_ascii_digit())
        || suffix
            .chars()
            .next()
            .is_some_and(|ch| !ch.is_whitespace() && !matches!(ch, '·' | '・' | '•'))
    {
        return None;
    }
    let seconds = seconds.parse::<u32>().ok()?;
    (seconds < 60).then_some(minutes.parse::<u32>().ok()? * 60 + seconds)
}

pub(super) fn artist_matches(value: &str, artist: &str, version: Option<&str>) -> bool {
    let mut value = normalized(value);
    if let Some(version) = version {
        value = value.replace(&format!("({})", normalized(version)), "");
    }
    let expected = normalized(artist);
    !expected.is_empty()
        && std::iter::once(value.as_str())
            .chain(value.split(['-', '—', '–', '·', '|', '/', '@', ':', '：']))
            .any(|credit| unlabel(credit) == expected)
}

fn unlabel(text: &str) -> &str {
    ["歌手", "作者", "演唱", "音乐人"]
        .iter()
        .find_map(|prefix| text.strip_prefix(prefix))
        .unwrap_or(text)
        .trim_start_matches([':', '：'])
        .trim()
}

fn direct_name(label: &str, requested: &str) -> bool {
    let label = normalized(label);
    let name = normalized(requested);
    let Some(mut rest) = label.strip_prefix(&name) else {
        return false;
    };
    if let Some(group) = rest.strip_prefix('(') {
        let Some((description, suffix)) = group.split_once(')') else {
            return false;
        };
        if description.is_empty() || description.contains('(') {
            return false;
        }
        rest = suffix;
    }
    rest.is_empty()
        || rest
            .strip_prefix(['-', '—', '–'])
            .is_some_and(|credit| !credit.is_empty() && !credit.contains('#'))
}

pub(super) fn cards(nodes: &[Node], name: Option<&str>, version: Option<&str>) -> Vec<Card> {
    let mut rows: Vec<_> = nodes
        .iter()
        .filter(|node| node.y > 350 && node.y < 2350)
        .filter_map(|node| duration(&node.text).map(|seconds| (node, seconds)))
        .collect();
    rows.sort_by_key(|(node, _)| node.y);
    let mut previous = 350;
    let mut results = Vec::new();
    for (ending, seconds) in rows {
        let lower = previous.max(ending.y.saturating_sub(220));
        previous = ending.y.saturating_add(35);
        let mut items: Vec<_> = nodes
            .iter()
            .filter(|n| lower < n.y && n.y <= ending.y && n.x > 240 && !std::ptr::eq(*n, ending))
            .collect();
        items.sort_by_key(|item| item.y);
        if items.iter().any(|item| item.text.starts_with('与')) {
            continue;
        }
        if name.is_some_and(|name| !items.iter().any(|item| name_matches(&item.text, name))) {
            continue;
        }
        items.retain(|item| !matches!(item.text.as_str(), "使用" | "收藏按钮" | "剪辑" | "删除"));
        let Some(first) = items.first() else {
            continue;
        };
        let mut title = first.text.as_str();
        let mut artist = items
            .iter()
            .skip(1)
            .find(|item| item.y > first.y)
            .map_or("", |item| item.text.as_str());
        let mut credited = false;
        if let Some(name) = name {
            if let Some(label) = artist
                .strip_prefix("包含歌曲")
                .filter(|_| name_matches(artist, name))
            {
                let (song, credit) = label
                    .trim_start_matches([':', '：'])
                    .split_once(['-', '—', '–'])
                    .unwrap_or((label, ""));
                title = song.trim();
                artist = credit.trim();
                credited = true;
            } else if normalized(artist) == normalized(name) {
                title = artist;
                artist = "";
            } else if !direct_name(title, name) {
                continue;
            }
        }
        if version.is_some_and(|version| !normalized(title).contains(&normalized(version))) {
            continue;
        }
        results.push(Card {
            track: Track {
                name: title.into(),
                artist: unlabel(artist).into(),
                seconds,
                card_title: first.text.clone(),
                credited_original: credited,
            },
            x: first.x,
            y: first.y,
            lower,
            upper: ending.y.saturating_add(40),
        });
    }
    results
}

pub(super) fn same(left: &Track, right: &Track) -> bool {
    normalized(&left.name) == normalized(&right.name)
        && normalized(&left.artist) == normalized(&right.artist)
        && left.seconds == right.seconds
        && normalized(&left.card_title) == normalized(&right.card_title)
        && left.credited_original == right.credited_original
}

pub(super) fn choose<'a>(
    rows: &'a [Candidate],
    name: &str,
    artist: Option<&str>,
    version: Option<&str>,
    fallback: Fallback,
    preferred: Option<&Preference>,
) -> Result<Option<(&'a Candidate, bool, bool)>, &'static str> {
    let mut unique = Vec::new();
    for row in rows {
        if !unique
            .iter()
            .any(|prior: &&Candidate| same(&prior.track, &row.track))
        {
            unique.push(row);
        }
    }
    let exact: Vec<_> = unique
        .iter()
        .copied()
        .filter(|row| {
            artist.is_none_or(|artist| artist_matches(&row.track.artist, artist, version))
        })
        .collect();
    let is_fallback = exact.is_empty();
    let mut pool = if !is_fallback {
        exact
    } else if fallback.permitted() {
        unique
    } else {
        Vec::new()
    };
    if let Some(preferred) = preferred {
        if let Some(found) = pool
            .iter()
            .copied()
            .find(|row| same(&row.track, &preferred.track))
        {
            return Ok(Some((found, is_fallback, true)));
        }
    }
    if version.is_none() {
        let bare: Vec<_> = pool
            .iter()
            .copied()
            .filter(|row| normalized(&row.track.name) == normalized(name))
            .collect();
        if !bare.is_empty() {
            pool = bare;
        }
        let direct: Vec<_> = pool
            .iter()
            .copied()
            .filter(|row| !row.track.credited_original)
            .collect();
        if !direct.is_empty() {
            pool = direct;
        }
    }
    if pool.len() > 1 && !fallback.permitted() {
        return Err("多个符合条件的音乐结果，停止选择");
    }
    Ok(pool
        .into_iter()
        .min_by(|a, b| (a.track.seconds, &a.track.artist).cmp(&(b.track.seconds, &b.track.artist)))
        .map(|found| (found, is_fallback, false)))
}

#[cfg(test)]
#[test]
fn mobile_music_matches_versions_exact_credits_and_an_existing_receipt() {
    let node = |text: &str, y: u16| Node {
        text: text.into(),
        x: 500,
        y,
        bounds: [300, y - 10, 700, y + 10],
        editable: false,
        focused: false,
        actual_text: None,
        input_hint: None,
    };
    let nodes = [
        node("不烧心ＢＧＭ（剪辑版）", 450),
        node("作者：小田音乐社", 490),
        node("0:20", 550),
        node("不烧心BGM(剪辑版)", 750),
        node("小田", 790),
        node("0：39 · 使用", 850),
    ];
    let rows = cards(&nodes, Some("不烧心BGM"), Some("剪辑版"));
    assert_eq!(rows.len(), 2);
    assert!(!artist_matches(&rows[0].track.artist, "小田", None));
    assert!(cards(&nodes, Some("不烧心BGM"), Some("钢琴版")).is_empty());
    let candidates: Vec<_> = rows
        .into_iter()
        .map(|card| Candidate {
            track: card.track,
            query: "不烧心BGM".into(),
            page: 0,
            any_short: false,
        })
        .collect();
    let chosen = choose(
        &candidates,
        "不烧心BGM",
        Some("小田"),
        Some("剪辑版"),
        Fallback::Shortest,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(chosen.0.track.seconds, 39);
    assert!(!chosen.1);
    let preferred = Preference {
        track: candidates[1].track.clone(),
        receipt: "original-receipt".into(),
        query: "不烧心BGM".into(),
    };
    let chosen = choose(
        &candidates,
        "不烧心BGM",
        None,
        Some("剪辑版"),
        Fallback::Shortest,
        Some(&preferred),
    )
    .unwrap()
    .unwrap();
    assert_eq!(chosen.0.track.seconds, 39);
    assert!(chosen.2);
    assert_eq!(normalized(" Ｓtraße　"), "strasse");
}
