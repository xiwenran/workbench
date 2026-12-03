pub const COMMANDS: &[&str] = &[
    "workbench_pick_directory",
    "workbench_pick_attachments",
    "workbench_import_clipboard_attachment",
    "workbench_capture_snapshot",
    "workbench_list_snapshot_windows",
    "workbench_cancel_snapshot_selection",
    "workbench_save_snapshot",
    "workbench_save_sketch",
    "workbench_pick_mobile_note",
    "workbench_pick_rongjing_batch_output",
    "workbench_rongjing_batch_output",
    "workbench_start_rongjing_batch",
    "workbench_export_rongjing",
    "workbench_export_document_pages",
    "workbench_stop_document_run",
    "workbench_import_rongjing_presentation",
    "workbench_codex_login",
    "workbench_feishu_settings",
    "workbench_yixiaoer_settings",
    "workbench_bitbrowser_settings",
    "workbench_product_settings",
    "workbench_register_knowledge",
    "workbench_pick_knowledge_initialization_parent",
    "workbench_pick_knowledge_sync_source",
    "workbench_confirm_collaboration",
    "workbench_confirm_github_backup",
    "workbench_configure_wechat_receiver",
    "workbench_workspace_git_action",
    "workbench_open_workspace_directory",
    "workbench_reveal_history_file",
    "workbench_open_mcp_verification",
    "workbench_open_external_link",
    "workbench_open_conversation_link",
    "workbench_select_conversation",
    "workbench_copy_reply",
    "workbench_copy_research_text",
    "workbench_open_research_source",
    "workbench_restore_github_backup",
    "workbench_computer_use_status",
    "workbench_computer_use_set_enabled",
    "workbench_computer_use_open_permissions",
    "workbench_path_exists",
    "workbench_select_input",
];

#[cfg(test)]
#[test]
fn registered_native_handlers_match_the_workbench_acl() {
    let window = include_str!("native_window.rs");
    let handlers = window
        .split_once(".invoke_handler(tauri::generate_handler![")
        .and_then(|(_, tail)| tail.split_once("])").map(|(handlers, _)| handlers))
        .expect("缺少工作台原生命令注册");
    let mut registered = handlers
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            entry
                .strip_prefix("crate::native_commands::")
                .expect("原生命令模块无效")
        })
        .collect::<Vec<_>>();
    let mut allowed = COMMANDS.to_vec();
    registered.sort_unstable();
    allowed.sort_unstable();
    assert_eq!(registered, allowed);
}
