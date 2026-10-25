/** Portable transformation of Echo project-adapter templates. */
export const projectTemplateProvenance = {
  version: 1,
  sources: { "project-template.claude.md": "760f421bf7794aeff000a045b0dfeaa96194354782a9f0a923407e31cbe7e47a", "project-template.agents.md": "999e30281e06105b8c017048f111b5e7f6bf1e9e79ae645f5ff212215f115b5d", "init-project.sh": "e2f04ed593392803743b05527a1e505b831f8f3264b72de7f420d887cb0a5732" },
  transformation: "保留项目概览、项目坐标、技术栈、项目护栏结构；移除作者账号、个人目录、旧模型路由和全局配置；登记使用工作台现有项目索引。"
} as const;
export const projectRuleNames = ["CLAUDE.md", "AGENTS.md"] as const;
export type ProjectRuleName = typeof projectRuleNames[number];
export function projectRuleTemplate(name: string, language: string, file: ProjectRuleName): string {
  const safe = (s: string) => s.replace(/[\r\n`|]/g, " ").trim();
  return `# ${safe(name)} — ${file === "CLAUDE.md" ? "Claude Code" : "Codex"} 项目说明

## 项目概览

**产品名**：${safe(name)}
**定位**：待补录。
**主要流程入口**：工作台中的本项目；具体流程待补录。
**用户语言**：${safe(language) || "待补录"}。

## 项目坐标

| 类别 | 入口 |
|---|---|
| 项目根目录 | 本文件所在目录（./） |
| 工作台登记 | 工作台「项目管理」中的本项目 |
| Claude Code 规范 | ./CLAUDE.md |
| Codex 规范 | ./AGENTS.md |

坐标只记录固定入口；实际进度以当前项目中的记录为准。知识库和外部 Echo 登记由项目所有者独立维护。

## 技术栈

待项目所有者补录：语言、框架和核心依赖。

## 项目专属护栏

遵守当前执行环境中的全局规则。在修改项目之前读取本项目现有规范；项目独有约束由项目所有者补录。
`;
}
