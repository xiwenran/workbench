import type { NativeSkill } from "@core/conversation-types.js";

export const SKILL_CATEGORIES = ["绘图技能", "视频技能", "文案技能", "其他技能"] as const;
export type SkillCategory = typeof SKILL_CATEGORIES[number];

// 自动归类顺序：外部工具对接类直接归「其他」；先按技能名判断，名字看不出再按说明里的明确用途词判断。
const TOOL_PREFIX = /^(lark-|obsidian-|vercel-|team-feishu|skill-|session-|subagent-)|review|crawler|analysis|deploy/i;
const BY_NAME: Array<[SkillCategory, RegExp]> = [
  ["视频技能", /video|rongjing|bgm|music|clip/i],
  ["绘图技能", /image|imagegen|draw|canvas|poster|cover|art|design|baby-book|material-export|ppt-redesign/i],
  ["文案技能", /writ|copy|note|memo|script|article|mail|style|beikegao|jiaoan|doc-coauthor/i],
];
const BY_DESCRIPTION: Array<[SkillCategory, RegExp]> = [
  ["视频技能", /视频(?!会议)|剪辑|配乐|口播/],
  ["绘图技能", /生图|出图|画图|插画|海报|封面图|配图/],
  ["文案技能", /文案|写作|逐字稿|讲稿|教案|备课稿|公众号文章/],
];

export function skillCategory(skill: Pick<NativeSkill, "name" | "description">): SkillCategory {
  if (TOOL_PREFIX.test(skill.name)) return "其他技能";
  return BY_NAME.find(([, pattern]) => pattern.test(skill.name))?.[0]
    ?? BY_DESCRIPTION.find(([, pattern]) => pattern.test(skill.description))?.[0]
    ?? "其他技能";
}
