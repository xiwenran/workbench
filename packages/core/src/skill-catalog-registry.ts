import type { SkillCatalog, SkillDimension } from "./skill-catalog-types.js";

const choice = (value: string, label: string, description: string) => ({ value, label, description });
function field(key: string, label: string, options: ReturnType<typeof choice>[], defaultValue = options[0]!.value): SkillDimension {
  return { key, label, required: true, default: defaultValue, options };
}
function catalog(id: string, displayName: string, instruction: string, structure: SkillDimension, count?: { max: number; default: number; min?: number; key?: string }, wide = false): SkillCatalog {
  const dimensions = [structure];
  if (count) dimensions.push(field(count.key ?? "count", "数量", Array.from({ length: count.max - (count.min ?? 1) + 1 }, (_, i) => {
    const n = i + (count.min ?? 1); return choice(String(n), `${n} 张`, `生成 ${n} 张完整图片。`);
  }), String(count.default)));
  return {
    skillName: id, displayName, kind: "visual", multiImage: Boolean(count),
    multiImageSpec: count ? { minCount: count.min ?? 1, maxCount: count.max, countKey: count.key ?? "count" } : undefined,
    aspectRatios: wide ? [{ value: "16:9", label: "横版 16:9", default: true }, { value: "4:3", label: "横版 4:3" }] : [{ value: "3:4", label: "竖版 3:4", default: true }, { value: "1:1", label: "方图 1:1" }, { value: "16:9", label: "横版 16:9" }],
    inlineBasePrompt: `你正在为图言制作${displayName}。${instruction}以用户提供的事实和文字为依据，先确定阅读顺序，再组织画面。中文文字清晰，标题、正文与图形有明确层级；多张作品保持人物、配色和视觉语言一致。参考样张仅借鉴配色、构图与视觉语言，人物、数字与示例内容均以本轮材料为准；数量由本轮消息指定。生成可直接使用的完整图片。`,
    dimensions,
    quickPresets: structure.options.map((item) => ({ id: item.value, label: item.label, description: item.description, dimensions: Object.fromEntries(dimensions.map((d) => [d.key, d.key === structure.key ? item.value : d.default!])) }))
  };
}
function styles(options: Array<[string, string, string]>) {
  const dimension = field("style", "风格", options.map(([value, label, description]) => choice(value, label, description)));
  dimension.options = dimension.options.map((option) => ({ ...option, previewUrl: `/workflow-previews/${option.value}.png`,
    ...(option.value.startsWith("cards-") ? { previewPages: [
      { url: `/workflow-previews/${option.value}.png`, label: "封面" },
      { url: `/workflow-previews/${option.value}-${option.value === "cards-journal" ? "structure" : "plan"}.png`, label: "内容 1" },
      { url: `/workflow-previews/${option.value}-example.png`, label: "内容 2" },
      { url: `/workflow-previews/${option.value}-ending.png`, label: "收尾" }
    ] } : {}) }));
  return dimension;
}
const catalogs: SkillCatalog[] = [
  catalog("tuyan-cards", "小红书卡片", "将主题拆为有连续阅读价值的卡片，封面用少量文字突出主题与收获；内容页标题降级，正文有实际信息量与分组层级，按材料安排解释、例子或步骤，装饰服从阅读，不把各页全做大字封面；收尾页简短总结或提出行动。", styles([["cards-journal", "纸感手记", "采用纸白底、细腻纸张肌理、森林绿与杏色，手写标题、植物与笔记本拼贴辅助说明；封面、内容页与收尾页沿用统一页眉与留白节奏，内页展开具体信息。"], ["cards-bold", "醒目大字", "以番茄红、淡黄与黑色组织撕纸感大字、强对比色块和清晰分区，正文分组对齐，重点数字突出；封面抓住主题，内容页用清单、步骤或实例展开，收尾归纳行动。"]]), { max: 10, default: 4 }),
  catalog("tuyan-infographic", "信息图", "把信息关系转成一张可读图解，数值保留单位与来源，不补造数据。", styles([["info-diagram", "清晰图解", "浅薄荷底与森林绿组织立体纸艺小场景、连贯路径与短标签表达实际关系，按流程、比较或层级组织完整图解，分组留白清楚，颜色只标示类别与重点。"], ["info-dashboard", "数据看板", "用深海军蓝底、钴蓝、青色与珊瑚橙，结合整齐网格、指标卡与条形图建立完整信息看板，重点数值醒目，图表带清晰标签、单位与图例；按材料选择合适图表，保持阅读顺序。"]])),
  catalog("tuyan-cover", "封面图", "围绕一个核心主题建立视觉焦点，保留标题安全边距。", styles([["cover-editorial", "杂志留白", "以纸白、深绿与暖橙的克制杂志排版组织大标题、短副题与静物斜向光影，宽松留白与精确对齐形成层次，色彩简洁，标题在缩略图中仍清楚。"], ["cover-scene", "场景光影", "用深蓝青色与暖琥珀的写实绘画夜景或主题物件建立焦点，以自然光影、前后景和材质表现氛围；标题置于稳定留白区，与主体保持清楚的明暗对比。"]])),
  catalog("tuyan-comic", "知识漫画", "用角色行动和对话解释知识，先交代问题，再呈现尝试与理解，角色形象跨页一致。", styles([["comic-gentle", "轻松四格", "使用圆润人物、蓝绿奶油色与暖橙色、手绘线稿，每页四格依次呈现问题、行动、发现与结果；对话气泡简短可读，表情与动作解释知识。"], ["comic-cinematic", "叙事分镜", "以墨蓝与暖橙色、大小有变化的分格、远近景切换与有方向的光影推动情节，关键动作占据主要画格，人物造型和场景连续，对话与因果顺序清楚。"]]), { max: 8, default: 4 }),
  catalog("tuyan-illustration", "文章配图", "从文章关键段落提取一个值得视觉表达的观点，每张配图对应明确段落，补充正文理解。", styles([["article-flat", "平面隐喻", "用蓝、珊瑚、黄与薄荷色的几何剪纸形体、整洁色块构成编辑插画，将段落观点转成易懂的物件或人物关系，画面聚焦一个隐喻并保留呼吸空间。"], ["article-painted", "柔和手绘", "采用水粉笔触、纸张质感与鼠尾草绿、暖珊瑚和奶油色，以人物动作和环境细节表达段落中的情绪或观点，主体明确，多张保持笔触与色调一致。"]]), { max: 6, default: 3 }, true),
  catalog("tuyan-slides", "PPT 幻灯片", "按演示顺序设计图片型幻灯片，一页一个主要结论，图表与讲解层级清楚。图片内文字属于图片，不宣称可编辑。", styles([["slides-teaching", "清晰讲解", "用清楚的结论标题、核心示意图与短解释组成一页，纸白底、深绿与珊瑚强调，按内容使用三列图解，充足留白适合投屏阅读；前后页按概念、示例和应用递进。"], ["slides-reporting", "简洁汇报", "采用冷浅灰底、深蓝与钴蓝，统一网格与明确对齐，状态和行动分区清楚，围绕目标、证据和行动安排页面，突出重点数据与判断，图表标签和结论层级适合投屏。"]]), { max: 8, default: 5, min: 3, key: "slides" }, true)
];
export function getCatalog(skillName: string): SkillCatalog {
  const found = catalogs.find((item) => item.skillName === skillName);
  if (!found) throw new Error(`当前做图入口或旧参数已不支持，请重新选择：${skillName}`);
  return found;
}
export function listCatalogs(): SkillCatalog[] { return [...catalogs]; }
export const listVisualCatalogs = listCatalogs;
