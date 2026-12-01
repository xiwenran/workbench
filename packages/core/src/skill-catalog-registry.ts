import type { SkillCatalog } from "./skill-catalog-types.js";
import visualCatalogs from "./visual-catalogs.json" with { type: "json" };

const catalogs = (visualCatalogs as SkillCatalog[]).map(item => ({ ...item, multiImageSpec: item.multiImageSpec }));

export function getCatalog(skillName: string): SkillCatalog {
  const found = catalogs.find((item) => item.skillName === skillName);
  if (!found) throw new Error(`当前做图入口或旧参数已不支持，请重新选择：${skillName}`);
  return found;
}

export function listCatalogs(): SkillCatalog[] {
  return [...catalogs];
}

export const listVisualCatalogs = listCatalogs;
