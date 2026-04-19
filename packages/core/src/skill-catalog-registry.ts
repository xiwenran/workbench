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
  defaultValue?: string,
  screenshotDir?: string
): SkillDimension {
  return { key, label, required, options, default: defaultValue, screenshotDir };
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
    dimension("type", "类型", true, [
      option("hero", "视觉主图", "references/types.md"),
      option("conceptual", "概念表达", "references/types.md"),
      option("typography", "文字主导", "references/types.md"),
      option("metaphor", "隐喻", "references/types.md"),
      option("scene", "场景", "references/types.md"),
      option("minimal", "极简", "references/types.md")
    ]),
    dimension("palette", "色调", true, [
      option("warm", "暖调", "references/palettes/warm.md"),
      option("elegant", "雅致", "references/palettes/elegant.md"),
      option("cool", "冷调", "references/palettes/cool.md"),
      option("dark", "暗调", "references/palettes/dark.md"),
      option("earth", "大地色", "references/palettes/earth.md"),
      option("vivid", "高饱和", "references/palettes/vivid.md"),
      option("pastel", "粉彩", "references/palettes/pastel.md"),
      option("mono", "单色", "references/palettes/mono.md"),
      option("retro", "复古", "references/palettes/retro.md"),
      option("duotone", "双色调", "references/palettes/duotone.md"),
      option("macaron", "马卡龙", "references/palettes/macaron.md")
    ]),
    dimension("rendering", "渲染风格", true, [
      option("flat-vector", "扁平矢量", "references/renderings/flat-vector.md"),
      option("hand-drawn", "手绘", "references/renderings/hand-drawn.md"),
      option("painterly", "绘画感", "references/renderings/painterly.md"),
      option("digital", "数字插画", "references/renderings/digital.md"),
      option("pixel", "像素", "references/renderings/pixel.md"),
      option("chalk", "粉笔", "references/renderings/chalk.md"),
      option("screen-print", "丝网印刷", "references/renderings/screen-print.md")
    ]),
    dimension("text", "文字", true, [
      option("none", "无文字", "references/dimensions/text.md"),
      option("title-only", "仅标题", "references/dimensions/text.md"),
      option("title-subtitle", "标题 + 副标题", "references/dimensions/text.md"),
      option("text-rich", "文字丰富", "references/dimensions/text.md")
    ], "title-only"),
    dimension("mood", "氛围", true, [
      option("subtle", "克制", "references/dimensions/mood.md"),
      option("balanced", "平衡", "references/dimensions/mood.md"),
      option("bold", "强烈", "references/dimensions/mood.md")
    ], "balanced"),
    dimension("font", "字体", true, [
      option("clean", "简洁无衬线", "references/dimensions/font.md"),
      option("handwritten", "手写", "references/dimensions/font.md"),
      option("serif", "衬线", "references/dimensions/font.md"),
      option("display", "展示体", "references/dimensions/font.md")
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

const INFOGRAPHIC_LAYOUT_LABELS: Record<string, string> = {
  "linear-progression": "线性递进",
  "binary-comparison": "双向对比",
  "comparison-matrix": "对比矩阵",
  "hierarchical-layers": "层级结构",
  "tree-branching": "树状分支",
  "hub-spoke": "辐射中心",
  "structural-breakdown": "结构拆解",
  "bento-grid": "九宫格",
  "iceberg": "冰山模型",
  "bridge": "桥接过渡",
  "funnel": "漏斗筛选",
  "isometric-map": "等距地图",
  "dashboard": "仪表盘",
  "periodic-table": "元素周期表",
  "comic-strip": "漫画条",
  "story-mountain": "故事山",
  "jigsaw": "拼图",
  "venn-diagram": "韦恩图",
  "winding-roadmap": "蜿蜒路线图",
  "circular-flow": "循环流程",
  "dense-modules": "高密度模块"
};

const INFOGRAPHIC_STYLE_LABELS: Record<string, string> = {
  "craft-handmade": "手工艺风",
  "claymation": "黏土动画",
  "kawaii": "可爱风",
  "storybook-watercolor": "绘本水彩",
  "chalkboard": "黑板粉笔",
  "cyberpunk-neon": "赛博霓虹",
  "bold-graphic": "粗粒设计",
  "aged-academia": "复古学术",
  "corporate-memphis": "商务孟菲斯",
  "technical-schematic": "技术图解",
  "origami": "折纸艺术",
  "pixel-art": "像素艺术",
  "ui-wireframe": "UI线框",
  "subway-map": "地铁路线",
  "ikea-manual": "宜家手册",
  "knolling": "俯拍排列",
  "lego-brick": "乐高积木",
  "pop-laboratory": "流行实验室",
  "morandi-journal": "莫兰迪日记",
  "retro-pop-grid": "复古波普格",
  "hand-drawn-edu": "手绘教育"
};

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
      "布局",
      true,
      INFOGRAPHIC_LAYOUTS.map((value) =>
        option(
          value,
          INFOGRAPHIC_LAYOUT_LABELS[value] ?? value,
          `references/layouts/${value}.md`
        )
      ),
      "bento-grid",
      "infographic-layouts"
    ),
    dimension(
      "style",
      "风格",
      true,
      INFOGRAPHIC_STYLES.map((value) =>
        option(value, INFOGRAPHIC_STYLE_LABELS[value] ?? value, `references/styles/${value}.md`)
      ),
      "craft-handmade",
      "infographic-styles"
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
    dimension("style", "风格", true, [
      option("cute", "甜美", "references/presets/cute.md"),
      option("fresh", "清新", "references/presets/fresh.md"),
      option("warm", "温暖", "references/presets/warm.md"),
      option("bold", "强冲击", "references/presets/bold.md"),
      option("minimal", "极简", "references/presets/minimal.md"),
      option("retro", "复古", "references/presets/retro.md"),
      option("pop", "流行", "references/presets/pop.md"),
      option("notion", "知识卡", "references/presets/notion.md"),
      option("chalkboard", "黑板", "references/presets/chalkboard.md"),
      option("study-notes", "学习笔记", "references/presets/study-notes.md"),
      option("screen-print", "海报", "references/presets/screen-print.md"),
      option("sketch-notes", "手绘笔记", "references/presets/sketch-notes.md")
    ], "notion", "xhs-images-styles"),
    dimension("layout", "布局", true, [
      option("sparse", "留白", "references/elements/canvas.md"),
      option("balanced", "均衡", "references/elements/canvas.md"),
      option("dense", "高密度", "references/elements/canvas.md"),
      option("list", "列表", "references/elements/canvas.md"),
      option("comparison", "对比", "references/elements/canvas.md"),
      option("flow", "流程", "references/elements/canvas.md"),
      option("mindmap", "脑图", "references/elements/canvas.md"),
      option("quadrant", "象限", "references/elements/canvas.md")
    ], "balanced", "xhs-images-layouts"),
    dimension("palette", "色调", true, [
      option("macaron", "马卡龙", "references/palettes/macaron.md"),
      option("warm", "暖调", "references/palettes/warm.md"),
      option("neon", "霓虹", "references/palettes/neon.md")
    ], "warm"),
    dimension("count", "数量", true, countOptions(10), "4")
  ],
  basePromptFile: "references/workflows/prompt-assembly.md",
  inlineBasePrompt: "# XHS Image Prompt Base\n\nCreate a Xiaohongshu-ready image card prompt sequence.",
  quickPresets: [
    {
      id: "knowledge-card",
      label: "知识卡组",
      description: "适合信息密集型内容",
      dimensions: {
        style: "notion",
        layout: "dense",
        palette: "warm",
        count: "4"
      }
    },
    {
      id: "chalk-tutorial",
      label: "黑板教程",
      description: "适合步骤说明和教学内容",
      dimensions: {
        style: "chalkboard",
        layout: "flow",
        palette: "macaron",
        count: "5"
      }
    },
    {
      id: "poster-series",
      label: "海报组图",
      description: "适合观点型内容和封面导流",
      dimensions: {
        style: "screen-print",
        layout: "comparison",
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
    dimension("art-style", "漫画风格", true, [
      option("ligne-claire", "清线风", "references/art-styles/ligne-claire.md"),
      option("manga", "日漫", "references/art-styles/manga.md"),
      option("realistic", "写实", "references/art-styles/realistic.md"),
      option("ink-brush", "水墨", "references/art-styles/ink-brush.md"),
      option("chalk", "粉笔", "references/art-styles/chalk.md"),
      option("minimalist", "极简", "references/art-styles/minimalist.md")
    ], "ligne-claire"),
    dimension("layout", "布局", true, [
      option("standard", "标准", "references/layouts/standard.md"),
      option("cinematic", "电影感", "references/layouts/cinematic.md"),
      option("dense", "高密度", "references/layouts/dense.md"),
      option("splash", "整页", "references/layouts/splash.md"),
      option("mixed", "混合", "references/layouts/mixed.md"),
      option("webtoon", "长条", "references/layouts/webtoon.md"),
      option("four-panel", "四格", "references/layouts/four-panel.md")
    ], "standard", "comic-layouts"),
    dimension("tone", "情感基调", true, [
      option("neutral", "中性", "references/tones/neutral.md"),
      option("warm", "温馨", "references/tones/warm.md"),
      option("dramatic", "戏剧", "references/tones/dramatic.md"),
      option("romantic", "浪漫", "references/tones/romantic.md"),
      option("energetic", "活力", "references/tones/energetic.md"),
      option("vintage", "复古", "references/tones/vintage.md"),
      option("action", "动作", "references/tones/action.md")
    ], "neutral"),
    dimension("preset", "特定预设", false, [
      option("ohmsha", "教程漫画", "references/presets/ohmsha.md"),
      option("wuxia", "武侠", "references/presets/wuxia.md"),
      option("shoujo", "少女漫", "references/presets/shoujo.md"),
      option("concept-story", "概念故事", "references/presets/concept-story.md"),
      option("four-panel", "四格预设", "references/presets/four-panel.md")
    ]),
    dimension("count", "数量", true, countOptions(8), "4")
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
    dimension("style", "风格", true, [
      option("notion", "知识感", "references/styles/notion.md"),
      option("warm", "温暖", "references/styles/warm.md"),
      option("minimal", "极简", "references/styles/minimal.md"),
      option("blueprint", "蓝图", "references/styles/blueprint.md"),
      option("watercolor", "水彩", "references/styles/watercolor.md"),
      option("elegant", "雅致", "references/styles/elegant.md"),
      option("vector-illustration", "矢量插画", "references/styles/vector-illustration.md")
    ], "notion", "article-illustrator-styles"),
    dimension("palette", "色调", true, [
      option("warm", "暖调", "references/palettes/warm.md"),
      option("macaron", "马卡龙", "references/palettes/macaron.md"),
      option("neon", "霓虹", "references/palettes/neon.md"),
      option("mono-ink", "墨色", "references/palettes/mono-ink.md")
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
