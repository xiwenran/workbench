use super::*;
use crate::workspace::knowledge::{register, SelectedRoot};
use std::fs;

const PAGE: &str = "\u{feff}# 现有页面\r\n\r\n<!-- sync:start section=\"操作\" -->\r\n旧区正文。\r\n<!-- sync:end -->\r\n\r\n<!-- sync:start section=\"保留\" -->\r\n另一同步区。\r\n<!-- sync:end -->\r\n页尾原文";
const RULE: &str = "# 规则\r\n\r\n## 实际来源\r\n这一节含原始规则。\r\n\r\n### 附属说明\r\n内层内容。\r\n\r\n## 另一章节\r\n不会出现在预览。\r\n";
const MAP: &str = r#"
approved_living_docs:
  - article: ~/Obsidian/PersonalWiki/规范/页.md
    allowed_sync_sections: [操作]
  - article: ~/Obsidian/PersonalWiki/隐藏/未读.md
    allowed_sync_sections: [操作]
mappings:
  - source_file: config/AGENTS.md
    section: 实际来源
    article: ~/Obsidian/PersonalWiki/规范/页.md
    sync_sections: [操作]
  - source_file: config/AGENTS.md
    section: 实际来源
    article: ~/Obsidian/PersonalWiki/隐藏/未读.md
    sync_sections: [操作]
"#;

#[cfg(target_os = "macos")]
#[test]
fn fixed_sync_reviews_old_diff_rejects_drift_and_keeps_a_verified_recovery_copy() {
    let fixture = tempfile::Builder::new()
        .prefix("workbench-sync-")
        .tempdir()
        .unwrap();
    let home = dunce::canonicalize(fixture.path()).unwrap();
    let app = home.join("app");
    let projects = home.join("projects");
    let vault = home.join("Obsidian/PersonalWiki");
    let directory = vault.join("规范");
    let target = directory.join("页.md");
    let echo = home.join("echo");
    for path in [
        &app,
        &projects,
        &directory,
        &echo.join("config"),
        &echo.join("docs"),
    ] {
        fs::create_dir_all(path).unwrap();
    }
    fs::write(&target, PAGE).unwrap();
    fs::write(echo.join("config/AGENTS.md"), RULE).unwrap();
    fs::write(echo.join("config/CLAUDE.md"), "# 旧规则\n").unwrap();
    let map = echo.join("docs/obsidian-sync-map.yml");
    fs::write(&map, MAP).unwrap();
    register(&app, &SelectedRoot::new(vault).unwrap(), &[directory]).unwrap();
    let workspace = Workspace::new(app.clone(), projects);
    let project = workspace
        .create_project(&json!({"name":"同步原项目"}))
        .unwrap();
    let project = project["project"]["id"].as_str().unwrap();
    let store = Store::open(&workspace, project).unwrap();
    let reply = "## 更新后的规则\n\n新的同步区正文。";
    let saved = crate::workspace::history::save_reply(
        &workspace,
        Some(project),
        "fixture-thread",
        "fixture-turn",
        "fixture-message",
        reply,
    )
    .unwrap();
    let draft = saved["item"]["id"].as_str().unwrap();
    let python = std::env::var_os("WORKBENCH_SYNC_TEST_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("python3"));
    let services = Services {
        app: &app,
        home: &home,
        workspace: &workspace,
        python: &python,
    };
    assert_eq!(services.routes().unwrap()["sourceConfigured"], false);
    let registered = app.join("echo-maintenance");
    fs::create_dir(&registered).unwrap();
    let legacy_registration = registered.join("connection.json");
    fs::write(&legacy_registration, "null").unwrap();
    assert_eq!(services.routes().unwrap()["sourceConfigured"], false);
    let legacy_source = json!({"root":echo}).to_string();
    fs::write(&legacy_registration, &legacy_source).unwrap();
    let existing = services.routes().unwrap();
    assert_eq!(existing["sourceConfigured"], true);
    assert_eq!(existing["routes"].as_array().unwrap().len(), 1);
    assert!(!app.join("knowledge-sync-source.json").exists());
    assert_eq!(
        fs::read_to_string(&legacy_registration).unwrap(),
        legacy_source
    );
    connect_source(&app, echo.clone()).unwrap();
    let routes = services.routes().unwrap();
    assert_eq!(routes["unauthorized"], 1);
    assert_eq!(routes["routes"].as_array().unwrap().len(), 1);
    let id = &routes["routes"][0]["routeId"];
    let input = json!({"projectId":project,"contentId":draft,"routeId":id});
    let review = |value: &Value| json!({"confirmed":true,"previewId":value["previewId"],"expectedPreviewHash":value["previewHash"]});
    let draft_file = store.path.join("content/items").join(format!("{draft}.md"));
    let source_changed = services.preview(&input).unwrap();
    fs::write(
        echo.join("config/AGENTS.md"),
        RULE.replace("内层内容", "规则改动"),
    )
    .unwrap();
    assert!(confirm(&app, &workspace, &review(&source_changed)).is_err());
    fs::write(echo.join("config/AGENTS.md"), RULE).unwrap();
    let map_changed = services.preview(&input).unwrap();
    fs::write(&map, format!("{MAP}\n# 映射版本变化")).unwrap();
    assert!(confirm(&app, &workspace, &review(&map_changed)).is_err());
    fs::write(&map, MAP).unwrap();
    let draft_changed = services.preview(&input).unwrap();
    fs::write(&draft_file, "改过的项目稿件").unwrap();
    assert!(confirm(&app, &workspace, &review(&draft_changed)).is_err());
    fs::write(&draft_file, reply).unwrap();
    let target_changed = services.preview(&input).unwrap();
    let original = PAGE.replace("页尾原文", "有人修改了页尾");
    fs::write(&target, &original).unwrap();
    assert!(confirm(&app, &workspace, &review(&target_changed)).is_err());
    assert_eq!(fs::read_to_string(&target).unwrap(), original);

    let draft_meta = draft_file.with_extension("json");
    let mut metadata: Value = serde_json::from_slice(&fs::read(&draft_meta).unwrap()).unwrap();
    let context = services.context(id.as_str().unwrap()).unwrap();
    let host = context.host().unwrap();
    metadata["source"]["hostSyncContext"] = host.clone();
    fs::write(&draft_meta, metadata.to_string()).unwrap();
    assert!(services.preview(&input).is_err());
    let run = uuid::Uuid::new_v4().to_string();
    metadata["knowledgeSyncDraft"] = json!(run);
    fs::write(&draft_meta, metadata.to_string()).unwrap();
    assert!(services.preview(&input).is_err());
    let app_runs = app.join("knowledge-sync-runs");
    fs::create_dir(&app_runs).unwrap();
    let host_record = json!({"id":run,"knowledgeSyncRun":{"version":1,"projectId":project,
        "storeIdentity":store.identity(),"draftId":draft,"threadId":"fixture-thread",
        "binding":{"host":host,"library":context.library.binding(),"ruleStamp":context.rule_stamp,
            "targetStamp":context.target.stamp()},
        "saved":{"contentSha256":digest(reply),"source":metadata["source"]}}});
    fs::write(
        app_runs.join(format!("{run}.json")),
        host_record.to_string(),
    )
    .unwrap();

    let old_thread = "aabc0000-0000-4000-8000-000000000001";
    let old_turn = "old-turn";
    let old_item = "old-item";
    let old_sha = digest(reply);
    let old_id = digest(json!([project, old_thread, old_turn, old_item, old_sha]).to_string());
    let old_id = format!(
        "{}-{}-5{}-a{}-{}",
        &old_id[..8],
        &old_id[8..12],
        &old_id[13..16],
        &old_id[17..20],
        &old_id[20..32]
    );
    let mut old_host = context.host().unwrap();
    use std::os::unix::fs::MetadataExt;
    let map_disk = fs::metadata(&map).unwrap();
    old_host["mapFingerprint"] = json!(digest(format!(
        r#"{{"root":{},"sha256":{},"dev":{},"ino":{}}}"#,
        json!(echo),
        json!(digest(MAP)),
        map_disk.dev(),
        map_disk.ino()
    )));
    let old_meta = json!({"id":old_id,"title":metadata["title"],"createdAt":now_ms(),"status":"draft",
        "source":{"threadId":old_thread,"turnId":old_turn,"itemId":old_item,"hostSyncContext":old_host}});
    store.write(&old_id, &old_meta, None, Some(reply)).unwrap();
    let old_request = json!({"projectId":project,"contentId":old_id,"routeId":id});
    assert!(services.preview(&old_request).is_err());
    let link = json!({"threadId":old_thread,"cwd":store.path,
        "preparation":{"mode":"knowledgePreparation","workflowId":"obsidian-capture","contractVersion":1,
            "maintenanceTools":1,"connection":context.library.binding()},
        "syncContext":{"threadId":old_thread,"turnId":old_turn,"itemId":old_item,"textSha256":old_sha,
            "callId":"old-host-call","connectionNonce":"old-host-connection","routeId":id,
            "sourceFileSha256":old_host["sourceFileSha256"],"mapFingerprint":old_host["mapFingerprint"],"targetZoneSha256":old_host["targetZoneSha256"]}});
    let links = app.join("codex-managed-conversation-links.json");
    fs::write(&links, json!([link]).to_string()).unwrap();
    assert_eq!(
        services.preview(&old_request).unwrap()["draftSource"]["threadId"],
        old_thread
    );
    let other = workspace
        .create_project(&json!({"name":"同名稿所在的另一项目"}))
        .unwrap();
    let other = other["project"]["id"].as_str().unwrap();
    Store::open(&workspace, other)
        .unwrap()
        .write(&old_id, &old_meta, None, Some(reply))
        .unwrap();
    assert!(services
        .preview(&json!({"projectId":other,"contentId":old_id,"routeId":id}))
        .is_err());

    let approved = services.preview(&input).unwrap();
    assert_eq!(approved["draftContent"], reply);
    assert_eq!(approved["draftSource"]["itemId"], "fixture-message");
    assert_eq!(
        approved["sourceContent"],
        "## 实际来源\r\n这一节含原始规则。\r\n\r\n### 附属说明\r\n内层内容。\r\n\r\n"
    );
    assert!(approved["diff"].as_str().unwrap().contains("-旧区正文。"));
    assert!(approved["diff"]
        .as_str()
        .unwrap()
        .contains("+新的同步区正文。"));
    assert_eq!(fs::read_to_string(&target).unwrap(), original);
    assert!(confirm(&app, &workspace, &json!({"confirmed":false,"previewId":approved["previewId"],"expectedPreviewHash":approved["previewHash"]})).is_err());
    let confirmation = review(&approved);
    let saved = confirm(&app, &workspace, &confirmation)
        .map_err(|error| error.value)
        .unwrap();
    let expected = original.replace("旧区正文。", reply);
    assert_eq!(fs::read_to_string(&target).unwrap(), expected);
    assert_eq!(saved["content"], expected);
    assert_eq!(saved["sha256"], digest(&expected));
    assert_eq!(
        fs::read_to_string(saved["backupPath"].as_str().unwrap()).unwrap(),
        original
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(saved["receiptPath"].as_str().unwrap()).unwrap())
            .unwrap()["status"],
        "saved"
    );
    assert!(confirm(&app, &workspace, &confirmation).is_err());
    assert_eq!(
        fs::read_to_string(echo.join("config/AGENTS.md")).unwrap(),
        RULE
    );
    assert_eq!(fs::read_to_string(&map).unwrap(), MAP);
    assert_eq!(
        fs::read_to_string(&legacy_registration).unwrap(),
        legacy_source
    );

    fs::write(
        &map,
        MAP.replace(
            "\n    sync_sections: [操作]",
            "\n    sync_sections: [操作, 操作]",
        ),
    )
    .unwrap();
    assert!(services.routes().is_err());
}
