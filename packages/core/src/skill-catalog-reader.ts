import { getCatalog } from "./skill-catalog-registry.js";
import type { SkillCatalog } from "./skill-catalog-types.js";

export async function readSkillCatalog(skillName: string): Promise<SkillCatalog> {
  return getCatalog(skillName);
}
