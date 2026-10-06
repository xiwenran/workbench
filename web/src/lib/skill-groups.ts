import type { NativeSkill } from "@core/conversation-types.js";

export interface SkillGroup {
  key: string;
  name: string;
  description: string;
  note: string;
  conflictNames: string[];
  sources: NativeSkill[];
}

/** 归组只改变展示；每个来源的原始调用信息和状态保留。 */
export function groupSkills(skills: NativeSkill[], query = ""): SkillGroup[] {
  const groups = new Map<string, SkillGroup>();
  const pathsByName = new Map<string, Set<string>>();
  for (const skill of skills) {
    const paths = pathsByName.get(skill.name) ?? new Set<string>();
    paths.add(skill.path);
    pathsByName.set(skill.name, paths);
  }
  for (const [index, skill] of skills.entries()) {
    const identity = skill.identity;
    const key = identity?.status === "checked" ? `content:${identity.contentHash}` : `unchecked:${index}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, name: skill.name, description: skill.description, note: "", conflictNames: [], sources: [] };
      groups.set(key, group);
    }
    group.sources.push(skill);
  }
  const search = query.trim().toLocaleLowerCase();
  return [...groups.values()].filter((group) => {
    group.conflictNames = [...new Set(group.sources.map((skill) => skill.name))].filter((name) => (pathsByName.get(name)?.size ?? 0) > 1);
    if (group.sources.length > 1) {
      const sources = new Set(group.sources.map((skill) => skill.identity?.status === "checked" ? skill.identity.sourceKey : skill.path));
      group.note = sources.size === 1 ? "同一来源，多个入口" : "说明相同，多个来源；实际能力与依赖需分别核验";
    } else if (group.sources[0].identity?.status === "unchecked") {
      group.note = `未完成重复检查：${group.sources[0].identity.reason}`;
    } else if (!group.sources[0].identity) {
      group.note = "未完成重复检查";
    }
    return !search || group.sources.some((skill) => skill.name.toLocaleLowerCase().includes(search) || skill.path.toLocaleLowerCase().includes(search));
  });
}
