use super::{escape, label, platform, rows};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt::Write,
};

pub(super) const METRICS: &[(&str, &str)] = &[
    ("views", "浏览／播放量"),
    ("likes", "点赞"),
    ("saves", "收藏"),
    ("comments", "评论"),
    ("shares", "分享"),
    ("followersGained", "涨粉"),
];
pub(super) const GROUPS: &[&str] = &["all", "account", "topic", "date", "hour", "platform"];
pub(super) const PAGE_SIZE: usize = 30;

pub(super) struct Filter {
    pub metric: String,
    pub group: String,
    pub order: String,
    pub topic: String,
    pub from: String,
    pub to: String,
    pub page: usize,
}

impl Default for Filter {
    fn default() -> Self {
        Self {
            metric: "views".into(),
            group: "all".into(),
            order: "desc".into(),
            topic: String::new(),
            from: String::new(),
            to: String::new(),
            page: 1,
        }
    }
}

impl Filter {
    pub(super) fn update(&mut self, input: &Value) {
        let key = |name: &str| input[name].as_str().unwrap_or_default();
        self.metric = METRICS
            .iter()
            .find(|(metric, _)| *metric == key("metric"))
            .map(|(metric, _)| *metric)
            .unwrap_or("views")
            .into();
        self.group = GROUPS
            .iter()
            .find(|group| **group == key("group"))
            .copied()
            .unwrap_or("all")
            .into();
        self.order = if key("order") == "asc" { "asc" } else { "desc" }.into();
        self.topic = key("topic").to_owned();
        let date = |value: &str| {
            let valid = value.len() == 10
                && value.bytes().enumerate().all(|(i, c)| {
                    if matches!(i, 4 | 7) {
                        c == b'-'
                    } else {
                        c.is_ascii_digit()
                    }
                });
            if valid {
                value.to_owned()
            } else {
                String::new()
            }
        };
        self.from = date(key("from"));
        self.to = date(key("to"));
        self.page = input["page"]
            .as_u64()
            .filter(|page| *page > 0)
            .and_then(|page| usize::try_from(page).ok())
            .unwrap_or(1);
    }
    pub(super) fn metric_label(&self, platform: &str) -> &str {
        if self.metric == "views" {
            return match platform {
                "douyin" => "播放量",
                "xhs" => "浏览量",
                _ => "浏览／播放量",
            };
        }
        METRICS
            .iter()
            .find(|(key, _)| *key == self.metric)
            .map(|(_, name)| *name)
            .unwrap_or("浏览／播放量")
    }
}

pub(super) struct Row<'a> {
    pub publication: &'a Value,
    pub account: &'a Value,
}

fn topic(publication: &Value) -> &str {
    publication["topic"]
        .as_str()
        .map(str::trim)
        .unwrap_or_default()
}

pub(super) fn selected_rows<'a>(
    publications: &'a [Value],
    by_id: &HashMap<&str, &'a Value>,
    includes: impl Fn(&Value) -> bool,
    keyword: &str,
    filter: &Filter,
) -> (Vec<Row<'a>>, usize) {
    let mut unknown = 0;
    let search = keyword.trim().to_lowercase();
    let bounded = !filter.from.is_empty() || !filter.to.is_empty();
    let mut output = Vec::new();
    for publication in publications {
        let Some(account) = publication["accountId"]
            .as_str()
            .and_then(|id| by_id.get(id))
            .copied()
        else {
            continue;
        };
        let work_topic = topic(publication);
        if !includes(account)
            || !filter.topic.is_empty()
                && (if filter.topic == "__untagged__" {
                    !work_topic.is_empty()
                } else {
                    work_topic != filter.topic
                })
            || !search.is_empty()
                && !["title", "topic", "platformPostId"]
                    .into_iter()
                    .any(|field| {
                        publication[field]
                            .as_str()
                            .is_some_and(|value| value.to_lowercase().contains(&search))
                    })
        {
            continue;
        }
        if bounded {
            let Some(day) = publication["analysis"]["publishDate"].as_str() else {
                unknown += 1;
                continue;
            };
            if !filter.from.is_empty() && day < filter.from.as_str()
                || !filter.to.is_empty() && day > filter.to.as_str()
            {
                continue;
            }
        }
        output.push(Row {
            publication,
            account,
        });
    }
    output.sort_by(|left, right| {
        use std::cmp::Ordering;
        let value = |row: &Row| {
            available(&row.publication["latest"]["metrics"][&filter.metric]).map(|(v, _)| v)
        };
        let order = match (value(left), value(right)) {
            (Some(a), Some(b)) => {
                if filter.order == "asc" {
                    a.total_cmp(&b)
                } else {
                    b.total_cmp(&a)
                }
            }
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        };
        order
            .then_with(|| platform_rank(left.account).cmp(&platform_rank(right.account)))
            .then_with(|| {
                left.account["id"]
                    .as_str()
                    .cmp(&right.account["id"].as_str())
            })
            .then_with(|| {
                left.publication["id"]
                    .as_str()
                    .cmp(&right.publication["id"].as_str())
            })
    });
    (output, unknown)
}

pub(super) fn topics_options(
    publications: &[Value],
    includes: impl Fn(&Value) -> bool,
    by_id: &HashMap<&str, &Value>,
    selected: &str,
) -> String {
    let values: BTreeSet<_> = publications
        .iter()
        .filter(|work| {
            work["accountId"]
                .as_str()
                .and_then(|id| by_id.get(id))
                .is_some_and(|account| includes(account))
        })
        .map(topic)
        .collect();
    let mut html = String::from(
        "<label><span class=\"visually-hidden\">选题</span><select name=\"topic\" aria-label=\"选题\"><option value=\"\">全部选题</option>",
    );
    for value in values {
        let key = if value.is_empty() {
            "__untagged__"
        } else {
            value
        };
        let label = if value.is_empty() {
            "未标记选题"
        } else {
            value
        };
        let active = if key == selected { " selected" } else { "" };
        write!(
            html,
            "<option value=\"{}\"{active}>{}</option>",
            escape(key),
            escape(label)
        )
        .unwrap();
    }
    html.push_str("</select></label>");
    html
}

pub(super) fn available(value: &Value) -> Option<(f64, bool)> {
    if value["status"] != "available" {
        return None;
    }
    let number = value["value"]
        .as_f64()
        .filter(|value| value.is_finite() && *value >= 0.0)?;
    Some((number, value["exact"] == true))
}

pub(super) fn growth(publication: &Value, metric: &str) -> String {
    let growth = &publication["analysis"]["growth"][metric];
    if let Some(value) = growth["value"].as_f64() {
        return format!("+{}", number(value));
    }
    label(&growth["reason"], "暂无可比数据")
}

fn platform_rank(account: &Value) -> usize {
    match account["platform"].as_str() {
        Some("xhs") => 0,
        Some("douyin") => 1,
        Some("x") => 2,
        _ => 3,
    }
}

fn number(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{value:.0}")
    } else {
        format!("{value:.2}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .into()
    }
}

fn stats<'a>(data: impl Iterator<Item = &'a Row<'a>>, metric: &str) -> String {
    let mut total = 0;
    let mut exact = true;
    let mut values = Vec::new();
    for row in data {
        total += 1;
        if let Some((value, is_exact)) = available(&row.publication["latest"]["metrics"][metric]) {
            values.push(value);
            exact &= is_exact;
        }
    }
    if values.is_empty() {
        return format!("<td>—</td><td>0／{total}</td><td>—</td><td>—</td>");
    }
    values.sort_by(f64::total_cmp);
    let count = values.len();
    let sum = values.iter().sum::<f64>();
    let mid = count / 2;
    let median = if count % 2 == 1 {
        values[mid]
    } else {
        values[mid - 1] / 2.0 + values[mid] / 2.0
    };
    let approx = if exact { "" } else { "约 " };
    format!(
        "<td>{approx}{}</td><td>{count}／{total}</td><td>{approx}{}</td><td>{approx}{}</td>",
        number(sum),
        number(sum / count as f64),
        number(median)
    )
}

fn render_metric_strip(html: &mut String, items: &[Row<'_>]) {
    let total = items.len();
    html.push_str("<section class=\"feedback-kpi-strip\" aria-label=\"核心指标与覆盖统计\">");
    write!(
        html,
        "<div class=\"feedback-kpi-card\"><span class=\"feedback-kpi-card__label\">已记录作品</span><strong class=\"feedback-kpi-card__value\">{total}</strong><small class=\"feedback-kpi-card__meta\">当前筛选样本</small></div>"
    )
    .unwrap();
    for (key, name) in METRICS {
        let mut count = 0usize;
        let mut exact = true;
        let mut sum = 0.0;
        for row in items {
            if let Some((value, is_exact)) = available(&row.publication["latest"]["metrics"][*key]) {
                count += 1;
                sum += value;
                exact &= is_exact;
            }
        }
        let val = if count == 0 {
            "—".to_owned()
        } else if exact {
            number(sum)
        } else {
            format!("约 {}", number(sum))
        };
        write!(
            html,
            "<div class=\"feedback-kpi-card\"><span class=\"feedback-kpi-card__label\">{name}</span><strong class=\"feedback-kpi-card__value\">{val}</strong><small class=\"feedback-kpi-card__meta\">{count}／{total} 篇有数</small></div>"
        )
        .unwrap();
    }
    html.push_str("</section>");
}

fn render_group_card(html: &mut String, title: &str, mode: &str, items: &[Row<'_>], filter: &Filter) {
    let metric = escape(filter.metric_label(""));
    write!(
        html,
        "<section class=\"feedback-compare-card\"><header class=\"feedback-compare-card__head\"><h3>{title}</h3><span>{metric}</span></header><div class=\"feedback-table-wrap\"><table><thead><tr><th>分组</th><th>平台</th><th>合计</th><th>覆盖</th><th>均值</th><th>中位</th></tr></thead><tbody>"
    )
    .unwrap();
    let mut groups: BTreeMap<(usize, String), (String, Vec<&Row<'_>>)> = BTreeMap::new();
    for row in items {
        let name = match mode {
            "topic" => label(&row.publication["topic"], "未标记选题"),
            "date" => label(&row.publication["analysis"]["publishDate"], "未知发布时间"),
            "hour" => row.publication["analysis"]["publishHour"]
                .as_str()
                .map(|hour| {
                    let hour = escape(hour);
                    format!("{hour}:00–{hour}:59")
                })
                .unwrap_or_else(|| "未知发布时间".into()),
            "platform" => platform(&row.account["platform"]).into(),
            _ => label(&row.account["name"], "账号"),
        };
        let key = if mode == "account" {
            row.account["id"].as_str().unwrap_or("").to_owned()
        } else {
            name.clone()
        };
        groups
            .entry((platform_rank(row.account), key))
            .or_insert_with(|| (name, Vec::new()))
            .1
            .push(row);
    }
    let mut ordered: Vec<(String, &'static str, Vec<&Row<'_>>, f64)> = groups
        .into_values()
        .map(|(name, rows)| {
            let site = platform(&rows[0].account["platform"]);
            let sum: f64 = rows
                .iter()
                .filter_map(|row| available(&row.publication["latest"]["metrics"][&filter.metric]).map(|(v, _)| v))
                .sum();
            (name, site, rows, sum)
        })
        .collect();
    if mode == "account" || mode == "topic" {
        ordered.sort_by(|a, b| {
            if filter.order == "asc" {
                a.3.total_cmp(&b.3)
            } else {
                b.3.total_cmp(&a.3)
            }
        });
    }
    for (name, site, rows, _) in ordered {
        write!(
            html,
            "<tr><td>{name}</td><td>{site}</td>{}</tr>",
            stats(rows.into_iter(), &filter.metric)
        )
        .unwrap();
    }
    html.push_str("</tbody></table></div></section>");
}

pub(super) fn render_groups(html: &mut String, items: &[Row<'_>], filter: &Filter) {
    if items.is_empty() {
        return;
    }
    render_metric_strip(html, items);
    if filter.group == "all" {
        html.push_str("<div class=\"feedback-compare-grid\">");
        render_group_card(html, "按账号对比", "account", items, filter);
        render_group_card(html, "按选题对比", "topic", items, filter);
        html.push_str("</div>");
    } else {
        let heading = match filter.group.as_str() {
            "topic" => "按选题对比",
            "date" => "按发布日期对比",
            "hour" => "按发布时段对比",
            "platform" => "按平台对比",
            _ => "按账号对比",
        };
        html.push_str("<div class=\"feedback-compare-single\">");
        render_group_card(html, heading, &filter.group, items, filter);
        html.push_str("</div>");
    }
}

pub(super) fn history<'a>(publication: &'a Value, basis: &str) -> Vec<&'a Value> {
    let mut points = Vec::new();
    let mut times = BTreeSet::new();
    for point in rows(publication, "history")
        .iter()
        .rev()
        .filter(|point| point["basis"] == basis)
    {
        if basis == "period"
            || point["observedMillis"]
                .as_i64()
                .is_none_or(|moment| times.insert(moment))
        {
            points.push(point);
        }
    }
    points
}
