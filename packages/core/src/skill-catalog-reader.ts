import fs from "node:fs/promises";
import path from "node:path";

import { getCatalog } from "./skill-catalog-registry.js";
import type { SkillCatalog } from "./skill-catalog-types.js";

interface ParsedFrontmatter {
  attributes: Record<string, string>;
  body: string;
}

function parseFrontmatter(markdown: string): ParsedFrontmatter {
  if (!markdown.startsWith("---\n")) {
    return {
      attributes: {},
      body: markdown
    };
  }

  const closingMarkerIndex = markdown.indexOf("\n---", 4);
  if (closingMarkerIndex === -1) {
    return {
      attributes: {},
      body: markdown
    };
  }

  const block = markdown.slice(4, closingMarkerIndex).trim();
  const body = markdown.slice(closingMarkerIndex + 4).replace(/^\n/, "");
  const attributes: Record<string, string> = {};

  for (const line of block.split("\n")) {
    if (!line || line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }

    const separatorIndex = line.indexOf(":");
    if (separatorIndex === -1) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    if (key) {
      attributes[key] = value;
    }
  }

  return { attributes, body };
}

export async function readSkillCatalog(vendorRoot: string, skillName: string): Promise<SkillCatalog> {
  const catalog = getCatalog(skillName);
  const skillFilePath = path.join(vendorRoot, skillName, "SKILL.md");
  const skillMarkdown = await fs.readFile(skillFilePath, "utf8");
  const frontmatter = parseFrontmatter(skillMarkdown);

  if (frontmatter.attributes.name && frontmatter.attributes.name !== catalog.skillName) {
    console.warn(
      `[skill-catalog-reader] frontmatter identity mismatch for ${skillName}: expected ${catalog.skillName}, got ${frontmatter.attributes.name}`
    );
  }

  return catalog;
}

export { parseFrontmatter as parseSkillCatalogFrontmatter };
