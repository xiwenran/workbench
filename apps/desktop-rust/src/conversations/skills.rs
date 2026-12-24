use crate::{backend::Engine, local_cli, workspace::Workspace};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

fn scan_skills_in_dir(root: &Path, scope: &str, seen: &mut HashSet<String>, out: &mut Vec<Value>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let skill_file = path.join("SKILL.md");
        if !skill_file.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned) else {
            continue;
        };
        let key = format!("{scope}:{name}");
        if !seen.insert(key) {
            continue;
        }
        let description = fs::read_to_string(&skill_file)
            .ok()
            .and_then(|text| extract_description(&text))
            .unwrap_or_default();
        out.push(json!({
            "name": name,
            "description": description,
            "path": skill_file.display().to_string(),
            "scope": scope,
            "enabled": true,
        }));
    }
}

fn extract_description(markdown: &str) -> Option<String> {
    for line in markdown.lines().take(24) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("description:") {
            let value = rest.trim().trim_matches('"').trim_matches('\'');
            if !value.is_empty() {
                return Some(value.chars().take(240).collect());
            }
        }
    }
    None
}

pub fn catalogue(
    engine: &Engine,
    _workspace: &Workspace,
    _thread: Option<&str>,
) -> Result<Value, String> {
    let mut seen_names = HashSet::new();
    let mut seen_scoped = HashSet::new();
    let mut skills = Vec::new();
    let active_overlay = engine.app_data.join("updates/active");
    for (base, scope) in [
        (active_overlay.join("agent-skills"), "bundled"),
        (engine.resources_dir.join("agent-skills"), "bundled"),
        (engine.resources_dir.join("product-workspace/skills"), "bundled"),
    ] {
        scan_skills_in_dir(&base, scope, &mut seen_scoped, &mut skills);
    }
    for item in &skills {
        if let Some(n) = item["name"].as_str() {
            seen_names.insert(n.to_owned());
        }
    }
    let home = local_cli::user_home_for_cli(&engine.home);
    let prefs = local_cli::read_preferences(&engine.app_data);
    let clients = engine.local_cli.probe_all(&home, false);
    let active_cli = local_cli::resolve_active_cli(prefs.active_cli, &clients);

    let mut extra = Vec::new();
    if let Some(cli) = active_cli {
        scan_skills_in_dir(&cli.skills_dir(&home), cli.as_str(), &mut seen_scoped, &mut extra);
    } else {
        for cli in local_cli::CliId::ALL {
            scan_skills_in_dir(&cli.skills_dir(&home), cli.as_str(), &mut seen_scoped, &mut extra);
        }
    }
    scan_skills_in_dir(&home.join(".agents").join("skills"), "agents", &mut seen_scoped, &mut extra);
    for item in extra {
        if let Some(n) = item["name"].as_str() {
            if seen_names.insert(n.to_owned()) {
                skills.push(item);
            }
        }
    }
    skills.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(json!({
        "skills": skills,
        "errors": []
    }))
}

pub fn configure(
    engine: &Engine,
    workspace: &Workspace,
    _input: &Value,
) -> Result<Value, String> {
    catalogue(engine, workspace, None)
}

pub(crate) fn managed_skill(
    engine: &Engine,
    _cwd: &Path,
    name: &str,
) -> Result<Option<Value>, String> {
    let candidates: [PathBuf; 4] = [
        engine
            .app_data
            .join("updates/active/agent-skills")
            .join(name)
            .join("SKILL.md"),
        engine
            .resources_dir
            .join("product-workspace/skills")
            .join(name)
            .join("SKILL.md"),
        engine
            .resources_dir
            .join("agent-skills")
            .join(name)
            .join("SKILL.md"),
        engine
            .codex_home
            .join("skills")
            .join(name)
            .join("SKILL.md"),
    ];
    for path in candidates {
        if path.is_file() {
            return Ok(Some(json!({
                "type": "skill",
                "name": name,
                "path": path.display().to_string(),
            })));
        }
    }
    Ok(None)
}

pub(crate) fn skill_item(attachment: &Value) -> Result<Value, String> {
    let name = attachment["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .ok_or("技能名称无效")?;
    let path = attachment["path"]
        .as_str()
        .filter(|p| Path::new(p).is_absolute() && !p.contains('\0'))
        .ok_or("技能路径无效")?;
    let resolved = dunce::canonicalize(path).map_err(|_| "技能文件不可访问")?;
    if !resolved.is_file() {
        return Err("技能路径必须指向有效的说明文件".into());
    }
    Ok(json!({
        "type": "skill",
        "name": name,
        "path": resolved,
    }))
}
