import type {
  SkillAspectRatio,
  SkillCatalog,
  SkillCatalogOption,
  SkillDimension
} from "./skill-catalog-types.js";

function option(
  value: string,
  label: string,
  referenceFile?: string,
  description?: string
): SkillCatalogOption {
  return { value, label, referenceFile, description };
}

function dimension(
  key: string,
  label: string,
  required: boolean,
  options: SkillCatalogOption[],
  defaultValue?: string
): SkillDimension {
  return { key, label, required, options, default: defaultValue };
}

function aspect(value: string, label: string, isDefault = false): SkillAspectRatio {
  return { value, label, default: isDefault || undefined };
}

const countOptions = (max: number) =>
  Array.from({ length: max }, (_, index) => option(String(index + 1), `${index + 1}`));

const COVER_CATALOG: SkillCatalog = {
  skillName: "baoyu-cover-image",
  displayName: "封面图",
  kind: "visual",
  aspectRatios: [
    aspect("16:9", "横版 16:9", true),
    aspect("2.35:1", "电影宽银幕 2.35:1"),
    aspect("4:3", "经典横版 4:3"),
    aspect("3:2", "摄影横版 3:2"),
    aspect("1:1", "方图 1:1"),
    aspect("3:4", "竖版 3:4")
  ],
  multiImage: false,
  dimensions: [
    dimension("type", "Type", true, [
      option("hero", "视觉主图", "references/types.md"),
      option("conceptual", "概念表达", "references/types.md"),
      option("typography", "Typography（文字主导）", "references/types.md"),
      option("metaphor", "Metaphor（隐喻）", "references/types.md"),
      option("scene", "Scene（场景）", "references/types.md"),
      option("minimal", "Minimal（极简）", "references/types.md")
    ]),
    dimension("palette", "Palette", true, [
      option("warm", "暖调", "references/palettes/warm.md"),
      option("elegant", "Elegant（雅致）", "references/palettes/elegant.md"),
      option("cool", "Cool（冷调）", "references/palettes/cool.md"),
      option("dark", "Dark（暗调）", "references/palettes/dark.md"),
      option("earth", "Earth（大地色）", "references/palettes/earth.md"),
      option("vivid", "Vivid（高饱和）", "references/palettes/vivid.md"),
      option("pastel", "Pastel（粉彩）", "references/palettes/pastel.md"),
      option("mono", "Mono（单色）", "references/palettes/mono.md"),
      option("retro", "Retro（复古）", "references/palettes/retro.md"),
      option("duotone", "Duotone（双色调）", "references/palettes/duotone.md"),
      option("macaron", "Macaron（马卡龙）", "references/palettes/macaron.md")
    ]),
    dimension("rendering", "Rendering", true, [
      option("flat-vector", "扁平矢量", "references/renderings/flat-vector.md"),
      option("hand-drawn", "Hand-drawn（手绘）", "references/renderings/hand-drawn.md"),
      option("painterly", "Painterly（绘画感）", "references/renderings/painterly.md"),
      option("digital", "Digital（数字插画）", "references/renderings/digital.md"),
      option("pixel", "Pixel（像素）", "references/renderings/pixel.md"),
      option("chalk", "Chalk（粉笔）", "references/renderings/chalk.md"),
      option("screen-print", "Screen-print（丝网印刷）", "references/renderings/screen-print.md")
    ]),
    dimension("text", "Text", true, [
      option("none", "无文字", "references/dimensions/text.md"),
      option("title-only", "仅标题", "references/dimensions/text.md"),
      option("title-subtitle", "标题 + 副标题", "references/dimensions/text.md"),
      option("text-rich", "文字丰富", "references/dimensions/text.md")
    ], "title-only"),
    dimension("mood", "Mood", true, [
      option("subtle", "Subtle（克制）", "references/dimensions/mood.md"),
      option("balanced", "Balanced（平衡）", "references/dimensions/mood.md"),
      option("bold", "Bold（强烈）", "references/dimensions/mood.md")
    ], "balanced"),
    dimension("font", "Font", true, [
      option("clean", "Clean（简洁无衬线）", "references/dimensions/font.md"),
      option("handwritten", "Handwritten（手写）", "references/dimensions/font.md"),
      option("serif", "Serif（衬线）", "references/dimensions/font.md"),
      option("display", "Display（展示体）", "references/dimensions/font.md")
    ], "clean")
  ],
  basePromptFile: "references/base-prompt.md",
  quickPresets: [
    {
      id: "editorial-hero",
      label: "编辑型主图",
      description: "文章头图和品牌化视觉主图",
      dimensions: {
        type: "hero",
        palette: "warm",
        rendering: "flat-vector",
        text: "title-only",
        mood: "balanced",
        font: "clean"
      }
    },
    {
      id: "conceptual-dark",
      label: "概念暗调",
      description: "更适合抽象观点和长文专题",
      dimensions: {
        type: "conceptual",
        palette: "dark",
        rendering: "digital",
        text: "title-subtitle",
        mood: "bold",
        font: "serif"
      }
    },
    {
      id: "minimal-typography",
      label: "极简文字",
      description: "强调标题识别和封面秩序",
      dimensions: {
        type: "typography",
        palette: "mono",
        rendering: "flat-vector",
        text: "text-rich",
        mood: "subtle",
        font: "display"
      }
    }
  ]
};

const INFOGRAPHIC_LAYOUTS = [
  "linear-progression",
  "binary-comparison",
  "comparison-matrix",
  "hierarchical-layers",
  "tree-branching",
  "hub-spoke",
  "structural-breakdown",
  "bento-grid",
  "iceberg",
  "bridge",
  "funnel",
  "isometric-map",
  "dashboard",
  "periodic-table",
  "comic-strip",
  "story-mountain",
  "jigsaw",
  "venn-diagram",
  "winding-roadmap",
  "circular-flow",
  "dense-modules"
] as const;

const INFOGRAPHIC_STYLES = [
  "craft-handmade",
  "claymation",
  "kawaii",
  "storybook-watercolor",
  "chalkboard",
  "cyberpunk-neon",
  "bold-graphic",
  "aged-academia",
  "corporate-memphis",
  "technical-schematic",
  "origami",
  "pixel-art",
  "ui-wireframe",
  "subway-map",
  "ikea-manual",
  "knolling",
  "lego-brick",
  "pop-laboratory",
  "morandi-journal",
  "retro-pop-grid",
  "hand-drawn-edu"
] as const;

const INFOGRAPHIC_CATALOG: SkillCatalog = {
  skillName: "baoyu-infographic",
  displayName: "信息图",
  kind: "visual",
  aspectRatios: [
    aspect("1:1", "方图 1:1", true),
    aspect("3:4", "竖版 3:4"),
    aspect("4:5", "社媒竖版 4:5")
  ],
  multiImage: false,
  dimensions: [
    dimension(
      "layout",
      "Layout",
      true,
      INFOGRAPHIC_LAYOUTS.map((value) =>
        option(
          value,
          value === "bento-grid" ? "九宫格" : `${value}`,
          `references/layouts/${value}.md`
        )
      ),
      "bento-grid"
    ),
    dimension(
      "style",
      "Style",
      true,
      INFOGRAPHIC_STYLES.map((value) =>
        option(value, `${value}`, `references/styles/${value}.md`)
      ),
      "craft-handmade"
    )
  ],
  basePromptFile: "references/base-prompt.md",
  inlineBasePrompt: "# Infographic Base Prompt\n\nCreate a high-density infographic from the supplied article context.",
  quickPresets: [
    {
      id: "knowledge-grid",
      label: "知识九宫格",
      description: "适合概览型知识卡和总结图",
      dimensions: {
        layout: "bento-grid",
        style: "craft-handmade"
      }
    },
    {
      id: "technical-breakdown",
      label: "技术拆解",
      description: "适合结构和系统说明",
      dimensions: {
        layout: "structural-breakdown",
        style: "technical-schematic"
      }
    },
    {
      id: "dense-guide",
      label: "高密度指南",
      description: "适合长文压缩和方法论整理",
      dimensions: {
        layout: "dense-modules",
        style: "pop-laboratory"
      }
    }
  ]
};

const XHS_CATALOG: SkillCatalog = {
  skillName: "baoyu-xhs-images",
  displayName: "小红书图组",
  kind: "visual",
  aspectRatios: [aspect("3:4", "竖版 3:4", true)],
  multiImage: true,
  multiImageSpec: {
    minCount: 1,
    maxCount: 10,
    countKey: "count"
  },
  dimensions: [
    dimension("preset", "Preset", true, [
      option("cute", "Cute（甜美）", "references/presets/cute.md"),
      option("fresh", "Fresh（清新）", "references/presets/fresh.md"),
      option("warm", "Warm（温暖）", "references/presets/warm.md"),
      option("bold", "Bold（强冲击）", "references/presets/bold.md"),
      option("minimal", "Minimal（极简）", "references/presets/minimal.md"),
      option("retro", "Retro（复古）", "references/presets/retro.md"),
      option("pop", "Pop（流行）", "references/presets/pop.md"),
      option("notion", "Notion（知识卡）", "references/presets/notion.md"),
      option("chalkboard", "Chalkboard（黑板）", "references/presets/chalkboard.md"),
      option("study-notes", "Study Notes（学习笔记）", "references/presets/study-notes.md"),
      option("screen-print", "Screen-print（海报）", "references/presets/screen-print.md"),
      option("sketch-notes", "Sketch Notes（手绘笔记）", "references/presets/sketch-notes.md")
    ], "notion"),
    dimension("palette", "Palette", true, [
      option("macaron", "Macaron（马卡龙）", "references/palettes/macaron.md"),
      option("warm", "暖调", "references/palettes/warm.md"),
      option("neon", "Neon（霓虹）", "references/palettes/neon.md")
    ], "warm"),
    dimension("count", "Count", true, countOptions(10), "4")
  ],
  basePromptFile: "references/workflows/prompt-assembly.md",
  inlineBasePrompt: "# XHS Image Prompt Base\n\nCreate a Xiaohongshu-ready image card prompt sequence.",
  quickPresets: [
    {
      id: "knowledge-card",
      label: "知识卡组",
      description: "适合信息密集型内容",
      dimensions: {
        preset: "notion",
        palette: "warm",
        count: "4"
      }
    },
    {
      id: "chalk-tutorial",
      label: "黑板教程",
      description: "适合步骤说明和教学内容",
      dimensions: {
        preset: "chalkboard",
        palette: "macaron",
        count: "5"
      }
    },
    {
      id: "poster-series",
      label: "海报组图",
      description: "适合观点型内容和封面导流",
      dimensions: {
        preset: "screen-print",
        palette: "warm",
        count: "3"
      }
    }
  ]
};

const COMIC_CATALOG: SkillCatalog = {
  skillName: "baoyu-comic",
  displayName: "知识漫画",
  kind: "visual",
  aspectRatios: [
    aspect("1:1", "方图 1:1"),
    aspect("3:4", "竖版 3:4", true),
    aspect("16:9", "横版 16:9")
  ],
  multiImage: true,
  multiImageSpec: {
    minCount: 1,
    maxCount: 8,
    countKey: "count"
  },
  dimensions: [
    dimension("art-style", "Art Style", true, [
      option("ligne-claire", "Ligne claire（清线）", "references/art-styles/ligne-claire.md"),
      option("manga", "Manga（日漫）", "references/art-styles/manga.md"),
      option("realistic", "Realistic（写实）", "references/art-styles/realistic.md"),
      option("ink-brush", "Ink-brush（水墨）", "references/art-styles/ink-brush.md"),
      option("chalk", "Chalk（粉笔）", "references/art-styles/chalk.md"),
      option("minimalist", "Minimalist（极简）", "references/art-styles/minimalist.md")
    ], "ligne-claire"),
    dimension("layout", "Layout", true, [
      option("standard", "Standard（标准）", "references/layouts/standard.md"),
      option("cinematic", "Cinematic（电影感）", "references/layouts/cinematic.md"),
      option("dense", "Dense（高密度）", "references/layouts/dense.md"),
      option("splash", "Splash（整页）", "references/layouts/splash.md"),
      option("mixed", "Mixed（混合）", "references/layouts/mixed.md"),
      option("webtoon", "Webtoon（长条）", "references/layouts/webtoon.md"),
      option("four-panel", "Four-panel（四格）", "references/layouts/four-panel.md")
    ], "standard"),
    dimension("tone", "Tone", true, [
      option("neutral", "Neutral（中性）", "references/tones/neutral.md"),
      option("warm", "Warm（温馨）", "references/tones/warm.md"),
      option("dramatic", "Dramatic（戏剧）", "references/tones/dramatic.md"),
      option("romantic", "Romantic（浪漫）", "references/tones/romantic.md"),
      option("energetic", "Energetic（活力）", "references/tones/energetic.md"),
      option("vintage", "Vintage（复古）", "references/tones/vintage.md"),
      option("action", "Action（动作）", "references/tones/action.md")
    ], "neutral"),
    dimension("preset", "Preset", false, [
      option("ohmsha", "Ohmsha（教程漫画）", "references/presets/ohmsha.md"),
      option("wuxia", "Wuxia（武侠）", "references/presets/wuxia.md"),
      option("shoujo", "Shoujo（少女漫）", "references/presets/shoujo.md"),
      option("concept-story", "Concept Story（概念故事）", "references/presets/concept-story.md"),
      option("four-panel", "Four-panel（四格预设）", "references/presets/four-panel.md")
    ]),
    dimension("count", "Count", true, countOptions(8), "4")
  ],
  basePromptFile: "references/base-prompt.md",
  quickPresets: [
    {
      id: "teaching-comic",
      label: "教程漫画",
      description: "适合知识讲解和方法教学",
      dimensions: {
        "art-style": "manga",
        layout: "standard",
        tone: "neutral",
        preset: "ohmsha",
        count: "4"
      }
    },
    {
      id: "story-comic",
      label: "故事漫画",
      description: "适合人物叙事和成长故事",
      dimensions: {
        "art-style": "ligne-claire",
        layout: "cinematic",
        tone: "warm",
        preset: "concept-story",
        count: "5"
      }
    },
    {
      id: "four-panel",
      label: "四格短漫",
      description: "适合轻量洞察和短篇结构",
      dimensions: {
        "art-style": "minimalist",
        layout: "four-panel",
        tone: "neutral",
        preset: "four-panel",
        count: "1"
      }
    }
  ]
};

const ARTICLE_ILLUSTRATOR_CATALOG: SkillCatalog = {
  skillName: "baoyu-article-illustrator",
  displayName: "文章配图",
  kind: "visual",
  aspectRatios: [
    aspect("16:9", "横版 16:9", true),
    aspect("4:3", "经典横版 4:3"),
    aspect("3:2", "摄影横版 3:2")
  ],
  multiImage: true,
  multiImageSpec: {
    minCount: 1,
    maxCount: 6,
    description: "按章节数自动决定"
  },
  dimensions: [
    dimension("style", "Style", true, [
      option("notion", "Notion（知识感）", "references/styles/notion.md"),
      option("warm", "Warm（温暖）", "references/styles/warm.md"),
      option("minimal", "Minimal（极简）", "references/styles/minimal.md"),
      option("blueprint", "Blueprint（蓝图）", "references/styles/blueprint.md"),
      option("watercolor", "Watercolor（水彩）", "references/styles/watercolor.md"),
      option("elegant", "Elegant（雅致）", "references/styles/elegant.md"),
      option("vector-illustration", "Vector Illustration（矢量插画）", "references/styles/vector-illustration.md")
    ], "notion"),
    dimension("palette", "Palette", true, [
      option("warm", "暖调", "references/palettes/warm.md"),
      option("macaron", "Macaron（马卡龙）", "references/palettes/macaron.md"),
      option("neon", "Neon（霓虹）", "references/palettes/neon.md"),
      option("mono-ink", "Mono Ink（墨色）", "references/palettes/mono-ink.md")
    ], "warm")
  ],
  basePromptFile: "references/prompt-construction.md",
  inlineBasePrompt: "# Article Illustration Prompt Base\n\nCreate illustration prompts per article section while preserving narrative consistency.",
  quickPresets: [
    {
      id: "edu-visual",
      label: "教育型配图",
      description: "适合说明文和知识文章",
      dimensions: {
        style: "notion",
        palette: "warm"
      }
    },
    {
      id: "editorial-diagram",
      label: "编辑图解",
      description: "适合观点型文章和结构拆解",
      dimensions: {
        style: "minimal",
        palette: "mono-ink"
      }
    },
    {
      id: "gentle-watercolor",
      label: "柔和彩绘",
      description: "适合叙事和生活方式类内容",
      dimensions: {
        style: "watercolor",
        palette: "warm"
      }
    }
  ]
};

const VISUAL_CATALOGS = [
  COVER_CATALOG,
  INFOGRAPHIC_CATALOG,
  XHS_CATALOG,
  COMIC_CATALOG,
  ARTICLE_ILLUSTRATOR_CATALOG
] as const;

const CATALOGS = new Map(VISUAL_CATALOGS.map((catalog) => [catalog.skillName, catalog]));

export function getCatalog(skillName: string): SkillCatalog {
  const catalog = CATALOGS.get(skillName);
  if (!catalog) {
    throw new Error(`Unknown catalog skill: ${skillName}`);
  }

  return catalog;
}

export function listCatalogs(): SkillCatalog[] {
  return [...VISUAL_CATALOGS];
}

export function listVisualCatalogs(): SkillCatalog[] {
  return listCatalogs();
}
