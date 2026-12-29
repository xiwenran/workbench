pub const COMMANDS: &[&str] = &[
    "workbench_pick_directory",
    "workbench_pick_rongjing_output",
    "workbench_rongjing_output",
    "workbench_start_rongjing_operation",
    "workbench_reveal_rongjing_output",
    "workbench_start_rongjing_batch",
    "workbench_import_rongjing_presentation",
    "workbench_feishu_settings",
    "workbench_yixiaoer_settings",
    "workbench_product_settings",
    "workbench_open_workspace_directory",
    "workbench_open_external_link",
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
