use crate::{
    backend::Engine, conversations::echo_hook_bundle, workspace::knowledge::ingest::Target,
};
use pulldown_cmark::{Event, Parser, Tag};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Seek},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const OUTPUT_LIMIT: u64 = 8 * 1024 * 1024;
const SOURCES: &[(&str, &str)] = &[
    (
        "obsidian_capture/capture.py",
        include_str!(
            "../../../../../resources/echo-runtime-sources/scripts/obsidian_capture/capture.py"
        ),
    ),
    (
        "obsidian_capture/types.yml",
        include_str!(
            "../../../../../resources/echo-runtime-sources/scripts/obsidian_capture/types.yml"
        ),
    ),
    (
        "obsidian_lint/fm_compat.py",
        include_str!(
            "../../../../../resources/echo-runtime-sources/scripts/obsidian_lint/fm_compat.py"
        ),
    ),
    (
        "obsidian_lint/graph.py",
        include_str!(
            "../../../../../resources/echo-runtime-sources/scripts/obsidian_lint/graph.py"
        ),
    ),
    (
        "obsidian_lint/nx_compat.py",
        include_str!(
            "../../../../../resources/echo-runtime-sources/scripts/obsidian_lint/nx_compat.py"
        ),
    ),
];

pub(in crate::backend) fn anchors(content: &str) -> Vec<&str> {
    let mut offset = 0;
    let mut lines = BTreeMap::new();
    let mut counts = HashMap::<&str, usize>::new();
    for line in content.split_inclusive('\n') {
        let clean = line.trim_end_matches(['\r', '\n']);
        lines.insert(offset, clean);
        *counts.entry(clean.trim()).or_default() += 1;
        offset += line.len();
    }
    let mut start = 0;
    if let Some(rest) = content
        .strip_prefix("---\n")
        .or_else(|| content.strip_prefix("---\r\n"))
    {
        start = content.len() - rest.len();
        let mut closed = false;
        for line in rest.split_inclusive('\n') {
            start += line.len();
            if matches!(line.trim_end_matches(['\r', '\n']), "---" | "...") {
                closed = true;
                break;
            }
        }
        if !closed {
            return Vec::new();
        }
    }
    let heading_level = |line: &str| {
        let marks = line.bytes().take_while(|ch| *ch == b'#').count();
        (marks > 0 && line[marks..].starts_with(char::is_whitespace)).then_some(marks)
    };
    let mut headings = Parser::new(&content[start..])
        .into_offset_iter()
        .filter_map(|(event, range)| {
            let Event::Start(Tag::Heading { .. }) = event else {
                return None;
            };
            let index = start + range.start;
            let line = *lines.get(&index)?;
            let level = heading_level(line)?;
            (level <= 6 && !line[level..].trim().is_empty()).then_some((index, line, level))
        })
        .collect::<Vec<_>>();
    let mut anchors = Vec::new();
    let mut next_raw = [None; 6];
    let mut next_heading = [None; 6];
    for (&index, &line) in lines.iter().rev() {
        // The original capture script stops at any heading-shaped raw line.
        // A fence/comment example must not cut a real section short.
        if let Some(&(position, heading, level)) = headings.last() {
            if position == index {
                if counts.get(heading.trim()) == Some(&1)
                    && next_raw[level - 1] == next_heading[level - 1]
                {
                    anchors.push(heading);
                }
                next_heading[level - 1..].fill(Some(index));
                headings.pop();
            }
        }
        if let Some(level) = heading_level(line).filter(|level| *level <= 6) {
            next_raw[level - 1..].fill(Some(index));
        }
    }
    anchors.reverse();
    anchors
}

pub(super) fn compute(
    engine: &Engine,
    target: &Target,
    draft: &str,
    section: Option<(&str, &str)>,
) -> Result<(String, String), String> {
    let (_, python) = echo_hook_bundle::bundled_python(engine)?;
    let name = target.path.rsplit('/').next().ok_or("目标文件名无效")?;
    compute_with_python(
        &python,
        name,
        &target.contents,
        &target.sha(),
        draft,
        section,
        "current",
    )
}

pub(in crate::backend) fn compute_zone(
    python: &Path,
    target: &Target,
    draft: &str,
    zone: &str,
) -> Result<(String, String), String> {
    let name = target.path.rsplit('/').next().ok_or("目标文件名无效")?;
    compute_with_python(
        python,
        name,
        &target.contents,
        &target.sha(),
        draft,
        None,
        zone,
    )
}

fn compute_with_python(
    python: &Path,
    name: &str,
    original: &str,
    original_sha: &str,
    draft: &str,
    section: Option<(&str, &str)>,
    zone: &str,
) -> Result<(String, String), String> {
    let case = tempfile::tempdir().map_err(|_| "记录流程临时目录无法创建")?;
    let prepare = || -> std::io::Result<()> {
        for (name, source) in SOURCES {
            let path = case.path().join("scripts").join(name);
            fs::create_dir_all(path.parent().expect("fixed source directory"))?;
            fs::write(path, source)?;
        }
        let mirror = case.path().join("mirror");
        fs::create_dir(&mirror)?;
        fs::write(mirror.join(name), original)?;
        fs::write(case.path().join("draft.md"), draft)?;
        let (capture_type, anchor) = section.unwrap_or(("project-current", zone));
        let route = match capture_type {
            "pitfall" => "project-pitfall",
            "standard" => "standard",
            _ => "project_current_update",
        };
        let operation = if section.is_some() {
            "append"
        } else {
            "replace_zone"
        };
        let duplicate = if section.is_some() {
            "block"
        } else {
            "replace"
        };
        let protocol = json!({"route_id":route,"template_id":capture_type,
            "target_file":name,"allowed_anchor":anchor,"operation":operation,
            "duplicate_policy":duplicate,"no_safe_route":"block",
            "requires_user_confirmation":true,"expected_source_sha256":original_sha});
        fs::write(case.path().join("protocol.json"), protocol.to_string())
    };
    prepare().map_err(|_| "记录流程隔离副本无法准备")?;

    let value = run_adapter(python, case.path(), include_str!("current_adapter.py"))?;
    if let Some(message) = value["blocked"].as_str() {
        return Err(format!("原记录流程拒绝此次预览：{message}"));
    }
    match (value["content"].as_str(), value["diff"].as_str()) {
        (Some(content), Some(diff)) => Ok((content.into(), diff.into())),
        _ => Err("原记录流程结果格式无效".into()),
    }
}

pub(in crate::backend) fn run_adapter(
    python: &Path,
    cwd: &Path,
    script: &str,
) -> Result<Value, String> {
    let mut output = tempfile::tempfile().map_err(|_| "记录流程临时结果无法创建")?;
    let child_output = output.try_clone().map_err(|_| "记录流程临时结果无法读取")?;
    let mut child = Command::new(python)
        .args(["-I", "-B", "-X", "utf8", "-c", script])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(child_output))
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动原记录流程")?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let result = loop {
        if output
            .metadata()
            .map_or(true, |meta| meta.len() > OUTPUT_LIMIT)
        {
            break Err("记录流程输出超过上限");
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(_)) | Err(_) => break Err("原记录流程无法生成预览，请核对当前区或章节"),
            Ok(None) if Instant::now() >= deadline => break Err("原记录流程预览超时"),
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result?;
    output.rewind().map_err(|_| "记录流程结果不可读取")?;
    let mut raw = Vec::new();
    output
        .take(OUTPUT_LIMIT + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "记录流程结果不可读取")?;
    if raw.len() as u64 > OUTPUT_LIMIT {
        return Err("记录流程输出超过上限".into());
    }
    serde_json::from_slice(&raw).map_err(|_| "原记录流程结果格式无效".into())
}

#[cfg(test)]
mod tests {
    use super::anchors;

    #[test]
    fn anchors_exclude_examples_duplicates_and_ambiguous_ends() {
        assert_eq!(
            anchors("# 真标题\n\n## 可追加\n\n正文\n"),
            ["# 真标题", "## 可追加"]
        );
        assert!(anchors("## 真实标题\n\n```md\n## 示例\n```\n").is_empty());
        assert!(anchors("## 重复\n\n## 重复\n").is_empty());
        assert_eq!(anchors("---\n# 文档头示例\n---\n\n## 正文\n"), ["## 正文"]);
    }
}
