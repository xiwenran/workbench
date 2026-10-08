/** Codex 0.160.0 已登记的线程级开关。保持 Echo hooks 配置，不开放执行工具。 */
export const PREPARATION_DISABLED_FEATURES = [
  "image_generation", "imagegenext", "shell_tool", "unified_exec", "apply_patch_freeform", "view_image",
  "multi_agent", "multi_agent_v2", "multi_agent_mode", "collab", "enable_fanout", "js_repl", "code_mode",
  "code_mode_host", "code_mode_only", "apps", "connectors", "plugins", "recommended_plugins", "remote_plugin",
  "skill_mcp_dependency_install", "skill_env_var_dependency_prompt", "request_permissions_tool", "request_permissions",
  "browser_use", "browser_use_external", "computer_use", "in_app_browser", "web_search", "web_search_request",
  "web_search_cached", "standalone_web_search", "search_tool", "tool_suggest", "tool_search", "workspace_dependencies",
  "deferred_executor", "deferred_tool_world_state", "sleep_tool", "memory_tool", "external_agent_memory_import",
  "in_app_local_automation", "remote_control", "worktrees", "codex_git_commit", "goals", "agent_message_board"
] as const;

export function preparationConfig(effective: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { web_search: "disabled" };
  for (const feature of PREPARATION_DISABLED_FEATURES) result[`features.${feature}`] = false;
  // config/read 返回合并后的声明表；未知或错误形状不能推断为无外部工具。
  for (const table of ["mcp_servers", "plugins"] as const) {
    const entries = effective[table];
    if (entries !== undefined && (!entries || typeof entries !== "object" || Array.isArray(entries))) {
      throw new Error(`准备模式无法确认工具边界：${table} 配置格式无效`);
    }
    for (const [name, entry] of Object.entries(entries ?? {})) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`准备模式无法确认工具边界：${table} 声明无效`);
      result[`${table}.${JSON.stringify(name)}.enabled`] = false;
    }
  }
  return result;
}

export const PREPARATION_POLICY = { sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user" } as const;
export function assertEmptyEnvironments(thread: Record<string, unknown>): void {
  if (!Array.isArray(thread.environments) || thread.environments.length) throw new Error("准备模式无法确认空执行环境，已拒绝续聊");
}

export function assertPreparationPolicy(response: { sandbox?: unknown; approvalPolicy?: unknown; approvalsReviewer?: unknown }): void {
  const sandbox = response.sandbox as { type?: unknown; networkAccess?: unknown } | undefined;
  if (sandbox?.type !== "readOnly" || sandbox.networkAccess !== false || response.approvalPolicy !== "never" || response.approvalsReviewer !== "user") {
    throw new Error("准备会话未恢复只读、禁联网与禁止审批的策略，已拒绝发送");
  }
}
