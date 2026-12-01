use super::*;
use markdown::Visible;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Entry,
    Moc,
    Inbox,
}

pub(super) struct Pending {
    pub(super) profile: std::path::PathBuf,
    pub(super) project: String,
    pub(super) run: String,
    entry: String,
    action: Action,
    view: Value,
    basis: String,
    target: Option<Target>,
    edit: Option<Edit>,
}

pub(super) static PREVIEWS: LazyLock<Mutex<HashMap<String, Pending>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn basis(record: &Record) -> String {
    let finished: Vec<_> = record.run()["outcomes"]
        .as_object()
        .into_iter()
        .flat_map(|map| map.iter())
        .filter(|(_, outcome)| !matches!(outcome["state"].as_str(), Some("pending" | "previewed")))
        .collect();
    digest(compact(&json!([
        record.run()["message"],
        record.run()["suggestions"],
        record.context()["references"],
        record.run()["inboxSha256"],
        record.run()["inboxMark"],
        finished
    ])))
}

pub(super) fn preview(
    app: &Path,
    store: &Store,
    record: &mut Record,
    input: &Value,
    lib: Library,
    action: Action,
) -> Result<Value, String> {
    let run = string(record.run(), "id")?.to_owned();
    let entry = if action == Action::Inbox {
        ""
    } else {
        string(input, "entryId")?
    };
    let preview_id = uuid::Uuid::new_v4().to_string();
    let mut view = json!({"runId":run,"previewId":preview_id,"expiresAt":now()+TTL});
    let mut edit = None;
    let mut target = None;
    if action == Action::Inbox {
        let plan = inbox_plan(record, &lib)?;
        let changes: Vec<_> = plan
            .iter()
            .map(|(_, line, marker)| (*line, marker.clone()))
            .collect();
        let inbox = lib.capture(string(record.run(), "inboxPath")?, false)?;
        if markdown::inbox(&inbox.contents)? != record.run()["entries"] {
            return Err("收件箱条目边界与冻结记录不一致".into());
        }
        let content = markdown::markers(&inbox.contents, &changes)?;
        if content.len() > PAGE_LIMIT {
            return Err("标记后的收件箱超过 1 MiB".into());
        }
        let editor = lib.edit(app, &inbox, &content)?;
        view["target"] = json!(inbox.absolute);
        view["content"] = content.into();
        view["addedMarkers"] = json!(plan.iter().map(|(_, _, marker)| marker).collect::<Vec<_>>());
        view["backupPath"] = json!(editor.backup(app));
        target = Some(inbox);
        edit = Some(editor);
    } else {
        let suggestion = record.suggestion(entry)?.clone();
        let outcome = &record.run()["outcomes"][entry];
        view["entryId"] = entry.into();
        view["status"] = "preview".into();
        let plan = if action == Action::Moc {
            moc(record, &lib, entry, &suggestion, outcome, &mut view)?
        } else {
            entry_plan(record, &lib, entry, &suggestion, outcome, &mut view)?
        };
        if let Some((page, authored, title, source, operation)) = plan {
            let original = &page.contents;
            let added = format!("{}{}\n", markdown::separator(original), authored.trim_end());
            let content = format!("{original}{added}");
            if content.len() > PAGE_LIMIT {
                return Err("知识页预览超过 1 MiB".into());
            }
            if operation != "create_only" {
                edit = Some(lib.edit(app, &page, &content)?);
            }
            let diff = format!(
                "--- {}\n+++ {}\n{}",
                if operation == "create_only" {
                    "/dev/null"
                } else {
                    &page.path
                },
                page.path,
                added
                    .lines()
                    .map(|line| format!("+{line}\n"))
                    .collect::<String>()
            );
            let mut save = json!({"previewId":preview_id,"expiresAt":view["expiresAt"],"targetPath":page.path,
                "target":page.absolute,"title":title,"content":content,"originalContent":original,
                "addedContent":added,"diff":diff,"bytes":content.len(),"sha256":digest(&content),
                "sourceSha256":source,"operation":operation,"version":"tuyan-single-page-v2"});
            if operation != "create_only" {
                save["originalSha256"] = page.sha().into();
            }
            if action == Action::Entry {
                let message = &record.run()["message"];
                let origin = json!({"threadId":record.run()["threadId"],"turnId":message["turnId"],"itemId":message["itemId"]});
                save["draftSource"] = origin.clone();
                let draft = save_text(store, &title, &authored, &origin)?;
                record.run_mut()["outcomes"][entry]["draftId"] = draft.into();
            }
            view["save"] = save;
            target = Some(page);
        }
        if action == Action::Entry {
            record.run_mut()["outcomes"][entry]["state"] = "previewed".into();
            record.persist(store)?;
        }
    }
    let basis = basis(record);
    let preview_hash = digest(compact(&json!([
        view,
        basis,
        lib.scope(),
        target.as_ref().map(Target::stamp)
    ])));
    view["previewHash"] = preview_hash.clone().into();
    if view["save"].is_object() {
        view["save"]["previewHash"] = preview_hash.into();
    }
    let mut pending = PREVIEWS.lock().map_err(|_| "沉淀预览服务暂不可用")?;
    pending.retain(|_, item| {
        item.view["expiresAt"]
            .as_u64()
            .is_some_and(|expiry| expiry > now())
            && !(item.profile == app
                && item.project == store.project
                && item.run == run
                && item.entry == entry
                && item.action == action)
    });
    if pending.len() >= 32 {
        return Err("待确认的沉淀预览过多，请先处理现有预览".into());
    }
    pending.insert(
        preview_id,
        Pending {
            profile: app.to_owned(),
            project: store.project.clone(),
            run,
            entry: entry.into(),
            action,
            view: view.clone(),
            basis,
            target,
            edit,
        },
    );
    Ok(view)
}

type PagePlan = (Target, String, String, String, &'static str);

fn entry_plan(
    record: &Record,
    lib: &Library,
    entry_id: &str,
    suggestion: &Value,
    outcome: &Value,
    view: &mut Value,
) -> Result<Option<PagePlan>, String> {
    if !matches!(record.run()["state"].as_str(), Some("review" | "partial"))
        || !matches!(
            outcome["state"].as_str(),
            Some("pending" | "previewed" | "failed")
        )
    {
        return Err("此条条目已处理、待核实或不再可确认".into());
    }
    let entry = record.run()["entries"]
        .as_array()
        .ok_or("沉淀条目记录无效")?
        .iter()
        .find(|row| row["id"] == entry_id)
        .ok_or("沉淀条目不存在")?;
    let decision = string(suggestion, "decision")?;
    if decision == "discard" {
        view["status"] = "discard".into();
        return Ok(None);
    }
    let refs = record.context()["references"]
        .as_array()
        .ok_or("参考页记录无效")?;
    let path = string(suggestion, "targetPath")?;
    let explicitly_selected = |path: &str| refs.iter().any(|item| item["path"] == path);
    match decision {
        "create" => (),
        "append" if explicitly_selected(path) => (),
        "link_only"
            if explicitly_selected(path)
                && explicitly_selected(string(suggestion, "linkToPath")?) =>
        {
            ()
        }
        _ => return Err("目标或补链来源超出已经明确选择的范围".into()),
    };
    if entry["url"].as_str().is_some_and(|source| {
        refs.iter()
            .map(|reference| &reference["content"])
            .chain(
                record.run()["outcomes"]
                    .as_object()
                    .into_iter()
                    .flat_map(|outcomes| outcomes.values())
                    .filter(|outcome| outcome["state"] == "saved")
                    .map(|outcome| &outcome["result"]["content"]),
            )
            .filter_map(Value::as_str)
            .any(|content| markdown::urls(content).any(|url| url == source))
    }) {
        view["status"] = "already_present".into();
        view["reason"] = "同一链接已存在于本次显式参考页或已保存结果。".into();
        return Ok(None);
    }
    let create = decision == "create";
    let target = lib.capture(path, create)?;
    let title = string(entry, "title")?;
    let authored = if decision == "link_only" {
        let link = string(suggestion, "linkToPath")?;
        if Visible::parse(&target.contents)?.contains_link(link)? {
            view["status"] = "already_present".into();
            view["reason"] = "目标页已有同一完整路径链接。".into();
            return Ok(None);
        }
        format!("- [[{}]]", markdown::wikilink(link)?)
    } else {
        let stamp = time::OffsetDateTime::now_utc().date();
        format!(
            "{}\n\n来源: [{}#{title}] · 引入日期 {stamp}",
            string(suggestion, "newContent")?.trim(),
            string(record.run(), "inboxPath")?
        )
    };
    let source = digest(&authored);
    Ok(Some((
        target,
        authored,
        title.into(),
        source,
        if create { "create_only" } else { "append" },
    )))
}

fn moc(
    record: &Record,
    lib: &Library,
    entry: &str,
    suggestion: &Value,
    outcome: &Value,
    view: &mut Value,
) -> Result<Option<PagePlan>, String> {
    if outcome["state"] != "saved" || !outcome["moc"].is_null() {
        return Err("此条没有可确认的导航补链".into());
    }
    let source = moc_source(record, lib, entry)?;
    let path = string(suggestion, "mocPath")?;
    let refs = record.context()["references"]
        .as_array()
        .ok_or("参考页记录无效")?;
    let components: Vec<_> = path.split('/').collect();
    if !matches!(components.as_slice(), ["项目", _, "MOC.md"])
        || !refs.iter().any(|item| item["path"] == path)
        || path == source.path
        || path.rsplit_once('/').map(|(parent, _)| parent)
            != source.path.rsplit_once('/').map(|(parent, _)| parent)
    {
        return Err("导航补链目标超出已经明确选择的同项目 MOC 范围".into());
    }
    let page = lib.capture(path, false)?;
    let visible = Visible::parse(&page.contents)?;
    if visible.contains_link(&source.path)? {
        view["status"] = "already_present".into();
        view["reason"] = "导航页已含同一完整路径链接。".into();
        return Ok(None);
    }
    let authored = format!(
        "{}- [[{}]]",
        visible.moc_heading()?,
        markdown::wikilink(&source.path)?
    );
    Ok(Some((
        page,
        authored,
        "加入项目导航页".into(),
        source.sha(),
        "append",
    )))
}

fn moc_source(record: &Record, lib: &Library, entry: &str) -> Result<Target, String> {
    let result = &record.run()["outcomes"][entry]["result"];
    let source = lib.capture(string(result, "path")?, false)?;
    if source.sha() != string(result, "sha256")? {
        return Err("已保存知识页发生变化，请核对补链来源".into());
    }
    Ok(source)
}

fn inbox_plan(record: &Record, lib: &Library) -> Result<Vec<(String, usize, String)>, String> {
    if record.run()["state"] != "completed" || !record.run()["inboxMark"].is_null() {
        return Err("只为已完成且未回写的记录预览收件箱标记".into());
    }
    let mut plan = Vec::new();
    let refs = record.context()["references"]
        .as_array()
        .ok_or("参考页记录无效")?;
    for row in record.run()["entries"].as_array().ok_or("条目记录无效")? {
        let id = string(row, "id")?;
        let outcome = &record.run()["outcomes"][id];
        if outcome["state"] != "saved" {
            continue;
        }
        let result = &outcome["result"];
        let path = string(result, "path")?;
        let target = lib.capture(path, false)?;
        let expected = refs
            .iter()
            .find(|reference| reference["path"] == path)
            .unwrap_or(result);
        if target.sha() != string(expected, "sha256")? {
            return Err(format!("已保存知识页发生变化，无法回写原条目：{path}"));
        }
        let line = row["endLine"].as_u64().ok_or("记录缺少条目边界")? as usize;
        plan.push((
            id.into(),
            line,
            format!("✅ 已 ingest → [[{}]]", markdown::wikilink(path)?),
        ));
    }
    if plan.is_empty() {
        return Err("此记录没有可核验的成功写入条目".into());
    }
    Ok(plan)
}

pub(super) fn confirm(
    app: &Path,
    store: &Store,
    record: &mut Record,
    input: &Value,
    lib: Library,
    action: Action,
) -> Result<Value, String> {
    if input["confirmed"] != true {
        return Err("请明确确认这次沉淀预览".into());
    }
    let preview_id = string(input, "previewId")?;
    let entry = if action == Action::Inbox {
        ""
    } else {
        string(input, "entryId")?
    };
    let mut item = {
        let mut pending = PREVIEWS.lock().map_err(|_| "沉淀预览服务暂不可用")?;
        let matches = pending.get(preview_id).is_some_and(|item| {
            item.action == action
                && item.project == store.project
                && item.run == record.run()["id"]
                && item.profile == app
                && item.entry == entry
        });
        if !matches {
            return Err("预览不存在、已使用或不属于这条记录".into());
        }
        pending.remove(preview_id).ok_or("预览已使用")?
    };
    if item.view["previewHash"] != input["expectedPreviewHash"]
        || item.basis != basis(record)
        || item.view["expiresAt"]
            .as_u64()
            .is_none_or(|expiry| expiry <= now())
    {
        return Err("预览摘要已变化或过期，请重新预览".into());
    }
    let plan = match action {
        Action::Inbox => {
            let plan = inbox_plan(record, &lib)?;
            if item.view["addedMarkers"]
                != json!(plan.iter().map(|(_, _, marker)| marker).collect::<Vec<_>>())
            {
                return Err("回写条目已变化，请重新预览".into());
            }
            plan
        }
        Action::Moc => {
            moc_source(record, &lib, entry)?;
            vec![]
        }
        Action::Entry => {
            if record.run()["outcomes"][entry]["state"] != "previewed" {
                return Err("条目不能重复确认".into());
            }
            vec![]
        }
    };
    if let Some(target) = item.target.as_ref() {
        target.verify(&lib)?;
    }
    if item.target.is_none() {
        let reason = if item.view["reason"].is_string() {
            item.view["reason"].clone()
        } else {
            record.suggestion(entry)?["reason"].clone()
        };
        let outcome = &mut record.run_mut()["outcomes"][entry];
        if action == Action::Moc {
            outcome["moc"] = json!({"state":"already_present","reason":item.view["reason"]});
        } else {
            outcome["state"] = if item.view["status"] == "discard" {
                "discarded"
            } else {
                "already_present"
            }
            .into();
            outcome["reason"] = reason;
        }
        finish(record);
        record.persist(store)?;
        return Ok(record.display());
    }
    let target = item.target.take().ok_or("沉淀目标缺失")?;
    let content = if action == Action::Inbox {
        string(&item.view, "content")?
    } else {
        string(&item.view["save"], "content")?
    };
    let result = json!({"status":"saved","path":target.path,"target":target.absolute,
        "content":content,"bytes":content.len(),"sha256":digest(content),"operation":item.view["save"]["operation"]});
    let mut mark = Value::Null;
    if action == Action::Inbox {
        mark = json!({"state":"saving","beforeSha256":target.sha(),"afterSha256":digest(content),
            "backupPath":item.view["backupPath"],"entryIds":plan.iter().map(|(id,_,_)|id).collect::<Vec<_>>()});
    }
    let mut estimated = Record {
        bytes: vec![],
        meta: record.meta.clone(),
    };
    saved(&mut estimated, action, entry, &target, &result, &mark, None)?;
    Store::checked_size(&estimated.meta)?;
    let expected_moc = if action == Action::Moc {
        Some(moc_source(record, &lib, entry)?)
    } else {
        None
    };
    let expected_inbox_results: Vec<Target> = plan
        .iter()
        .map(|(id, _, _)| {
            lib.capture(
                string(&record.run()["outcomes"][id]["result"], "path")?,
                false,
            )
        })
        .collect::<Result<_, _>>()?;
    let run = record.run_mut();
    match action {
        Action::Inbox => run["inboxMark"] = mark.clone(),
        Action::Moc => {
            run["outcomes"][entry]["moc"] = json!({"state":"saving","target":target.absolute})
        }
        Action::Entry => {
            run["outcomes"][entry]["state"] = "saving".into();
            run["outcomes"][entry]["target"] = json!(target.absolute);
        }
    }
    record.persist(store)?;
    let verify_sources = |swapped: bool| {
        frozen_except(app, store, record, swapped.then_some(target.path.as_str()))?;
        if swapped {
            let current = lib.capture(&target.path, false)?;
            if !current.same_location(&target) || current.contents != content {
                return Err("已写正文或其目录发生变化，请核对结果".into());
            }
        } else {
            target.verify(&lib)?;
        }
        if let Some(source) = &expected_moc {
            source.verify(&lib)?;
        }
        for source in &expected_inbox_results {
            source.verify(&lib)?;
        }
        Ok(())
    };
    let mut attempted = false;
    let written = (|| -> Result<(Target, Option<std::path::PathBuf>), String> {
        let guard = || verify_sources(false);
        guard()?;
        attempted = true;
        let (actual, backup) = if let Some(edit) = &mut item.edit {
            let (actual, backup) =
                edit.confirm(app, &lib, &target, &guard, &|| verify_sources(true))?;
            (actual, Some(backup))
        } else {
            (lib.create(app, &target, content, &guard)?, None)
        };
        if actual.contents != content {
            return Err("目标写入后的正文与确认预览不符".into());
        }
        verify_sources(true)?;
        Ok((actual, backup))
    })()
    .and_then(|(actual, backup)| {
        saved(
            record,
            action,
            entry,
            &actual,
            &result,
            &mark,
            backup.as_deref(),
        )?;
        record.persist(store)
    });
    if let Err(message) = written {
        if action == Action::Inbox {
            record.run_mut()["inboxMark"]["state"] = "unverified".into();
            record.run_mut()["inboxMark"]["reason"] = message.clone().into();
        } else {
            let state = if attempted { "unverified" } else { "failed" };
            let outcome = &mut record.run_mut()["outcomes"][entry];
            if action == Action::Moc {
                outcome["moc"]["state"] = state.into();
                outcome["moc"]["reason"] = message.clone().into();
            } else {
                outcome["state"] = state.into();
                outcome["reason"] = message.clone().into();
                outcome["errorCode"] = "INGEST_CONFIRM_FAILED".into();
            }
            record.run_mut()["state"] = "partial".into();
        }
        record
            .persist(store)
            .map_err(|_| "目标结果待核实，处理回执未更新。请查看原目标及恢复副本。")?;
        return Err(message);
    }
    Ok(record.display())
}

fn saved(
    record: &mut Record,
    action: Action,
    entry: &str,
    target: &Target,
    result: &Value,
    mark: &Value,
    backup: Option<&Path>,
) -> Result<(), String> {
    let stored = &mut record.meta["knowledgeIngest"];
    let run = &mut stored["run"];
    if action == Action::Inbox {
        let mut mark = mark.clone();
        mark["state"] = "saved".into();
        if let Some(path) = backup {
            mark["backupPath"] = json!(path);
        }
        run["inboxMark"] = mark.clone();
        run["inboxSha256"] = mark["afterSha256"].clone();
        stored["context"]["inboxSha256"] = mark["afterSha256"].clone();
        stored["inboxIdentity"] = target.stamp();
        return Ok(());
    }
    let outcome = &mut run["outcomes"][entry];
    if action == Action::Moc {
        outcome["moc"] = json!({"state":"saved","result":result});
    } else {
        outcome["state"] = "saved".into();
        outcome["result"] = result.clone();
        outcome["target"] = result["target"].clone();
        if let Some(fields) = outcome.as_object_mut() {
            fields.remove("errorCode");
            fields.remove("reason");
        }
    }
    if let Some(reference) = stored["context"]["references"]
        .as_array_mut()
        .ok_or("参考页记录无效")?
        .iter_mut()
        .find(|reference| reference["path"] == target.path)
    {
        reference["sha256"] = result["sha256"].clone();
        reference["content"] = result["content"].clone();
        stored["referenceIdentities"][&target.path] = target.stamp();
    }
    finish(record);
    Ok(())
}

fn finish(record: &mut Record) {
    let done = record.run()["outcomes"]
        .as_object()
        .is_some_and(|outcomes| {
            outcomes.values().all(|outcome| {
                matches!(
                    outcome["state"].as_str(),
                    Some("saved" | "already_present" | "discarded")
                )
            })
        });
    record.run_mut()["state"] = if done { "completed" } else { "partial" }.into();
}
