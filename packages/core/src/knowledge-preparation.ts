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

export function preparationInstructions(binding: import("./conversation-types.js").KnowledgePreparationBinding, content: string, writingContent: string, echo?: string): string {
  return [echo, `只读准备模式：本轮只能使用三个授权知识读取工具。原生 Skill 按精确名称与路径选择，其主文件可能受原生 8000 字节截断。以下为同一 SHA 的完整受控来源补充（${binding.rule.path}，SHA-256 ${binding.rule.sha256}），执行范围以本段准备限制为准。依据用户输入与授权文档完成概念确认、去向建议、关联与草稿。原 Skill 的依赖声明仅作提示，不代表依赖完整可用。需要原 Skill 脚本、辅助材料、网络或写入的步骤尚未接入，须明确说明；不得宣称已执行、已入库或已完成全流程。\n\n${content}`,
    `固定配套写作规范已由宿主受控读取并核对来源（${binding.companion.path}，SHA-256 ${binding.companion.sha256}，${binding.companion.bytes} 字节）。直接依据以下完整规范打磨聊天草稿，此固定规则引用独立于知识库授权目录，无需再通过 knowledge_read 读取该文件。知识库工具仍只访问用户授权目录。\n\n${writingContent}`].filter(Boolean).join("\n\n");
}
export function assertEmptyEnvironments(thread: Record<string, unknown>): void {
  if (!Array.isArray(thread.environments) || thread.environments.length) throw new Error("准备模式无法确认空执行环境，已拒绝续聊");
}

export function assertPreparationPolicy(response: { sandbox?: unknown; approvalPolicy?: unknown; approvalsReviewer?: unknown }): void {
  const sandbox = response.sandbox as { type?: unknown; networkAccess?: unknown } | undefined;
  if (sandbox?.type !== "readOnly" || sandbox.networkAccess !== false || response.approvalPolicy !== "never" || response.approvalsReviewer !== "user") {
    throw new Error("准备会话未恢复只读、禁联网与禁止审批的策略，已拒绝发送");
  }
}
