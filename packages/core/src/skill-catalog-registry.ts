import type { SkillCatalog, SkillDimension } from "./skill-catalog-types.js";

const choice = (value: string, label: string, description: string) => ({ value, label, description });
function field(key: string, label: string, options: ReturnType<typeof choice>[], defaultValue = options[0]!.value): SkillDimension {
  return { key, label, required: true, default: defaultValue, options };
}
const treatment = () => field("treatment", "画面表达", [
  choice("diagram", "图形讲解", "用简洁形状、连线和短标签呈现关系，阅读顺序清楚。"),
  choice("scene", "场景表达", "用具体人物、物件与环境承载主题，让画面说明内容。"),
  choice("lettering", "文字主导", "以醒目的标题与有节奏的文字排版为主体，辅助图形服务阅读。")
]);
const color = () => field("color", "配色", [
  choice("paper-green", "纸白与绿", "纸白底、深灰正文、绿色强调，保留充足明度对比。"),
  choice("sunset", "暖橙与蓝", "暖橙和深蓝互相衬托，用浅色承载正文。"),
  choice("ink", "黑白灰", "黑白灰组织层次，用面积和线条区分重点。")
]);
function catalog(id: string, displayName: string, instruction: string, structure: SkillDimension, count?: { max: number; default: number; min?: number; key?: string }, wide = false): SkillCatalog {
  const dimensions = [structure, treatment(), color()];
  if (count) dimensions.push(field(count.key ?? "count", "数量", Array.from({ length: count.max - (count.min ?? 1) + 1 }, (_, i) => {
    const n = i + (count.min ?? 1); return choice(String(n), `${n} 张`, `生成 ${n} 张完整图片。`);
  }), String(count.default)));
  return {
    skillName: id, displayName, kind: "visual", multiImage: Boolean(count),
    multiImageSpec: count ? { minCount: count.min ?? 1, maxCount: count.max, countKey: count.key ?? "count" } : undefined,
    aspectRatios: wide ? [{ value: "16:9", label: "横版 16:9", default: true }, { value: "4:3", label: "横版 4:3" }] : [{ value: "3:4", label: "竖版 3:4", default: true }, { value: "1:1", label: "方图 1:1" }, { value: "16:9", label: "横版 16:9" }],
    inlineBasePrompt: `你正在为图言制作${displayName}。${instruction}以用户提供的事实和文字为依据，先确定阅读顺序，再组织画面。中文文字清晰，标题、正文与图形有明确层级；多张作品保持人物、配色和视觉语言一致。生成可直接使用的完整图片。`,
    dimensions,
    quickPresets: structure.options.map((item) => ({ id: item.value, label: item.label, description: item.description, dimensions: Object.fromEntries(dimensions.map((d) => [d.key, d.key === structure.key ? item.value : d.default!])) }))
  };
}
function layouts(options: Array<[string, string, string]>) {
  const dimension = field("composition", "内容结构", options.map(([value, label, description]) => choice(value, label, description)));
  dimension.options = dimension.options.map((option) => ({ ...option, previewUrl: `/workflow-previews/${option.value}.svg` }));
  return dimension;
}
const catalogs: SkillCatalog[] = [
  catalog("tuyan-cards", "小红书卡片", "将主题拆为有连续阅读价值的卡片，封面说明收获，内页逐条展开，末页收束。", layouts([["cards-list", "要点清单", "标题下分组列出要点，每项用短句和独立信息块呈现。"], ["cards-steps", "操作步骤", "按先后顺序编号，每页说明一个可执行动作及必要条件。"]]), { max: 10, default: 4 }),
  catalog("tuyan-infographic", "信息图", "把信息关系转成一张可读图解，数值保留单位与来源，不补造数据。", layouts([["info-route", "流程路径", "沿明确方向连接步骤，在转折处说明条件或结果。"], ["info-compare", "并列对照", "各列采用相同维度比较，差异用对齐和分组呈现。"]])),
  catalog("tuyan-cover", "封面图", "围绕一个核心主题建立视觉焦点，保留标题安全边距。", layouts([["cover-focus", "主体聚焦", "一个主要物件或场景占据视觉中心，标题与主体互相呼应。"], ["cover-headline", "标题聚焦", "大标题构成第一视觉层，辅助图形与副标题形成次级层次。"]])),
  catalog("tuyan-comic", "知识漫画", "用角色行动和对话解释知识，先交代问题，再呈现尝试与理解，角色形象跨页一致。", layouts([["comic-panels", "四格讲解", "每页四格，依次表达问题、行动、发现和结果，对话简短。"], ["comic-story", "连贯故事", "用大小有变化的分格推进事件，格间因果清楚。"]]), { max: 8, default: 4 }),
  catalog("tuyan-illustration", "文章配图", "从文章关键段落提取一个值得视觉表达的观点，每张配图对应明确段落，补充正文理解。", layouts([["article-metaphor", "概念比喻", "用一个具体物件关系表达抽象观点，画面与段落含义对应。"], ["article-context", "情境描绘", "以段落中的行动和环境建立场景，突出与文章有关的细节。"]]), { max: 6, default: 3 }, true),
  catalog("tuyan-slides", "PPT 幻灯片", "按演示顺序设计图片型幻灯片，一页一个主要结论，图表与讲解层级清楚。图片内文字属于图片，不宣称可编辑。", layouts([["slides-explain", "讲解演示", "结论标题、核心图示、简短解释组成每页，前后页形成递进。"], ["slides-report", "汇报演示", "围绕目标、证据与行动组织页面，重点数据和决定醒目。"]]), { max: 8, default: 5, min: 3, key: "slides" }, true)
];
export function getCatalog(skillName: string): SkillCatalog {
  const found = catalogs.find((item) => item.skillName === skillName);
  if (!found) throw new Error(`当前做图入口或旧参数已不支持，请重新选择：${skillName}`);
  return found;
}
export function listCatalogs(): SkillCatalog[] { return [...catalogs]; }
export const listVisualCatalogs = listCatalogs;
