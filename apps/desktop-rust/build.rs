fn main() {
    let native = tauri_build::AppManifest::new().commands(&[
        "workbench_pick_directory",
        "workbench_pick_attachments",
        "workbench_pick_mobile_note",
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
        "workbench_confirm_github_backup",
        "workbench_configure_wechat_receiver",
        "workbench_workspace_git_action",
        "workbench_restore_github_backup",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(native))
        .expect("Tauri project configuration");
}
