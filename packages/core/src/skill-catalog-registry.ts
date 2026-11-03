import type { SkillCatalog, SkillDimension } from "./skill-catalog-types.js";

const choice = (value: string, label: string, description: string) => ({ value, label, description });
function field(key: string, label: string, options: ReturnType<typeof choice>[], defaultValue = options[0]!.value): SkillDimension {
  return { key, label, required: true, default: defaultValue, options };
}
function catalog(id: string, displayName: string, instruction: string, structure: SkillDimension, count?: { max: number; default: number; min?: number; key?: string }, wide = false): SkillCatalog {
  const dimensions = [structure, field("density", "内容密度", [
    choice("airy", "疏朗", "聚焦材料中的关键观点，精简每页要点并增加分组留白，让主要内容一眼可读。"),
    choice("balanced", "均衡", "清楚展示主要信息，以适量说明、清晰分组和留白保持阅读节奏。"),
    choice("rich", "充实", "在文字可读、分组清楚的前提下，充分使用实际材料展开解释、例子或步骤，必要时拆页；不补造事实、数据或例子。")
  ], "balanced")];
  if (count) dimensions.push(field(count.key ?? "count", "数量", Array.from({ length: count.max - (count.min ?? 1) + 1 }, (_, i) => {
    const n = i + (count.min ?? 1); return choice(String(n), `${n} 张`, `生成 ${n} 张完整图片。`);
  }), String(count.default)));
  const aspectRatios: SkillCatalog["aspectRatios"] = wide ? [{ value: "16:9", label: "横版 16:9", default: true }, { value: "4:3", label: "横版 4:3" }] : [{ value: "3:4", label: "竖版 3:4", default: true }, { value: "1:1", label: "方图 1:1" }, { value: "16:9", label: "横版 16:9" }];
  if (id === "tuyan-cover") aspectRatios.push({ value: "3:2", label: "横版 3:2" }, { value: "4:3", label: "横版 4:3" }, { value: "2.35:1", label: "电影宽 2.35:1" });
  else if (id === "tuyan-illustration") aspectRatios.push({ value: "3:2", label: "横版 3:2" }, { value: "1:1", label: "方图 1:1" });
  else if (!wide) aspectRatios.push({ value: "4:5", label: "竖版 4:5" });
  return {
    skillName: id, displayName, kind: "visual", multiImage: Boolean(count),
    multiImageSpec: count ? { minCount: count.min ?? 1, maxCount: count.max, countKey: count.key ?? "count" } : undefined,
    aspectRatios,
    inlineBasePrompt: `你正在为工作台制作${displayName}。${instruction}以用户提供的事实和文字为依据，先确定阅读顺序，再组织画面。中文文字清晰，标题、正文与图形有明确层级；多张作品保持人物、配色和视觉语言一致。参考样张仅借鉴配色、构图与视觉语言，人物、数字与示例内容均以本轮材料为准；数量由本轮消息指定。生成可直接使用的完整图片。`,
    dimensions,
    quickPresets: structure.options.map((item) => ({ id: item.value, label: item.label, description: item.description, dimensions: Object.fromEntries(dimensions.map((d) => [d.key, d.key === structure.key ? item.value : d.default!])) }))
  };
}
function styles(options: Array<[string, string, string, { firstContent: "structure" | "plan" }?]>) {
  const dimension = field("style", "风格", options.map(([value, label, description]) => choice(value, label, description)));
  dimension.options = options.map(([value, label, description, pages]) => ({ ...choice(value, label, description), previewUrl: `/workflow-previews/${value}.png`,
    ...(pages ? { previewPages: [
      { url: `/workflow-previews/${value}.png`, label: "封面" },
      { url: `/workflow-previews/${value}-${pages.firstContent}.png`, label: "内容 1" },
      { url: `/workflow-previews/${value}-example.png`, label: "内容 2" },
      { url: `/workflow-previews/${value}-ending.png`, label: "收尾" }
    ] } : {}) }));
  return dimension;
}
const catalogs: SkillCatalog[] = [
  catalog("tuyan-cards", "小红书卡片", "将主题拆为有连续阅读价值的卡片，封面用少量文字突出主题与收获；内容页标题降级，正文有实际信息量与分组层级，按材料安排解释、例子或步骤，装饰服从阅读，不把各页全做大字封面；收尾页简短总结或提出行动。", styles([["cards-journal", "纸感手记", "采用纸白底、细腻纸张肌理、森林绿与杏色，手写标题、植物与笔记本拼贴辅助说明；封面、内容页与收尾页沿用统一页眉与留白节奏，内页展开具体信息。", { firstContent: "structure" }], ["cards-bold", "醒目大字", "以番茄红、淡黄与黑色组织撕纸感大字、强对比色块和清晰分区，正文分组对齐，重点数字突出；封面抓住主题，内容页用清单、步骤或实例展开，收尾归纳行动。", { firstContent: "plan" }], ["cards-memo", "清爽备忘", "用干净白纸、浅蓝与黄色小标、简洁系统无衬线字组织日常记录，封面以简短主题与留白建立焦点；内容页以有信息量的正文、清单与小注释为主，标题降级，整套保持清晰行距和轻巧标记。", { firstContent: "structure" }], ["cards-felt-playground", "毛毡童话互动笔记", "毛毡玩偶、蓝紫云朵与奶油纸卡，少量橙色强调词；封面用大字说明主题，内容页围绕真实资料分步讲玩法或方法，末页说明使用或编辑步骤。人物和场景随主题变化，既可制作英语互动课件笔记，也可适配其他教师资料及儿童学习内容。 根据本轮真实材料制作整套图文。采用软糯羊毛毡玩偶与精致绘本质感，蓝紫粉和奶油白为主，重点词少量珊瑚橙，文字深蓝紫、正常字形、清楚对齐。封面标题显著，配贴合本篇内容的角色与场景；内页标题降级，按真实操作或讲法分组展开，说明文字足够大，图示辅助理解；末页给出真实使用步骤。人物、道具和场景随题材变化，不固定为某一个游戏。用户提供的真实截图保留原有功能含义；需要展示软件界面时引用真实截图或明确标示玩法示意。图上仅使用本轮给定文字，游戏数量、录音、评分、离线等功能均按材料核实，默认主题插画不是软件界面。多页人物造型与配色统一，标题和说明不遮挡主要图示。", { firstContent: "structure" }], ["cards-editorial", "简约杂志", "采用纸白、黑与砖红色，克制衬线大题搭配无衬线正文、细线网格与少量原创静物摄影拼贴；封面突出主题，内页缩小标题、丰富解释与实例，收尾简短归纳，形成连续的杂志阅读节奏。", { firstContent: "structure" }]]), { max: 10, default: 4 }),
  catalog("tuyan-infographic", "信息图", "把信息关系转成一张可读图解，数值保留单位与来源，不补造数据。", styles([["info-diagram", "清晰图解", "浅薄荷底与森林绿组织立体纸艺小场景、连贯路径与短标签表达实际关系，按流程、比较或层级组织完整图解，分组留白清楚，颜色只标示类别与重点。"], ["info-dashboard", "数据看板", "用深海军蓝底、钴蓝、青色与珊瑚橙，结合整齐网格、指标卡与条形图建立完整信息看板，重点数值醒目，图表带清晰标签、单位与图例；按材料选择合适图表，保持阅读顺序。"], ["info-compare", "左右对照", "用冷白浅蓝与暖橙区分比较双方，左右列采用一致维度与对齐网格，差异用标签、图示和重点色标清楚呈现；底部归纳有材料依据的结论，数值与事实来自用户材料。"], ["info-sketch", "手绘笔记", "在奶油纸底上用蓝墨水与珊瑚红组织手写感注解、手画箭头和轻巧图示，形成清楚的流程、关系或层级笔记；留白分组明确，正文与标注完整可读，装饰服务信息理解。"]])),
  catalog("tuyan-cover", "封面图", "围绕一个核心主题建立视觉焦点，保留标题安全边距。", styles([["cover-editorial", "杂志留白", "以纸白、深绿与暖橙的克制杂志排版组织大标题、短副题与静物斜向光影，宽松留白与精确对齐形成层次，色彩简洁，标题在缩略图中仍清楚。"], ["cover-scene", "场景光影", "用深蓝青色与暖琥珀的写实绘画夜景或主题物件建立焦点，以自然光影、前后景和材质表现氛围；标题置于稳定留白区，与主体保持清楚的明暗对比。"], ["cover-type", "文字海报", "以钴蓝、纸白与亮黄色建立醒目的文字海报，字本身构成画面主体，以字号、字重、对齐和疏密形成阅读顺序；只使用与主题有关的少量辅助图形，保留边距和标题完整性。"], ["cover-collage", "拼贴趣味", "用珊瑚红、薄荷绿与浅黄色的原创物件、几何形状和撕纸边缘形成丰富主题拼贴，主体与标题保持明确层级；物件关系呼应主题，细节丰富而阅读焦点清楚。"]])),
  catalog("tuyan-comic", "知识漫画", "用角色行动和对话解释知识，先交代问题，再呈现尝试与理解，角色形象跨页一致。", styles([["comic-gentle", "轻松四格", "使用圆润人物、蓝绿奶油色与暖橙色、手绘线稿，每页四格依次呈现问题、行动、发现与结果；对话气泡简短可读，表情与动作解释知识。"], ["comic-cinematic", "叙事分镜", "以墨蓝与暖橙色、大小有变化的分格、远近景切换与有方向的光影推动情节，关键动作占据主要画格，人物造型和场景连续，对话与因果顺序清楚。"], ["comic-flat", "扁平角色", "用紫蓝与橘粉色、简洁几何卡通人物和干净色块构成清晰四格，人物轮廓与表情保持一致，按问题、行动、发现和结果推进；短气泡对话清楚可读，画格之间因果连贯。"], ["comic-ink", "水墨小剧场", "采用留白水墨山水、现代原创人物与少量朱红色点，清楚分镜呈现人物行动和知识发现；保留墨色浓淡与空间呼吸，人物跨格一致，短气泡字迹清晰且知识结论对应材料。"]]), { max: 8, default: 4 }),
  catalog("tuyan-illustration", "文章配图", "从文章关键段落提取一个值得视觉表达的观点，每张配图对应明确段落，补充正文理解。", styles([["article-flat", "平面隐喻", "用蓝、珊瑚、黄与薄荷色的几何剪纸形体、整洁色块构成编辑插画，将段落观点转成易懂的物件或人物关系，画面聚焦一个隐喻并保留呼吸空间。"], ["article-painted", "柔和手绘", "采用水粉笔触、纸张质感与鼠尾草绿、暖珊瑚和奶油色，以人物动作和环境细节表达段落中的情绪或观点，主体明确，多张保持笔触与色调一致。"], ["article-isometric", "等距场景", "以精致三维等距视角呈现微缩工作桌或生活空间，用蓝绿与橙色、细腻材质和丰富物件构成编辑插画；围绕对应段落设置一个清楚的行动或物件关系，主体明确且细节服务观点。"], ["article-pencil", "铅笔速写", "在米白纸上以细腻石墨线条与淡蓝铅笔构成编辑速写，轻微水彩点色突出主题；保留手绘线条节奏与充足留白，用人物、物件或情境表达对应段落，整体柔和而主体清楚。"]]), { max: 6, default: 3 }, true),
  catalog("tuyan-slides", "PPT 幻灯片", "按演示顺序设计图片型幻灯片，一页一个主要结论，图表与讲解层级清楚。图片内文字属于图片，不宣称可编辑。", styles([["slides-teaching", "清晰讲解", "用清楚的结论标题、核心示意图与短解释组成一页，纸白底、深绿与珊瑚强调，按内容使用三列图解，充足留白适合投屏阅读；前后页按概念、示例和应用递进。"], ["slides-reporting", "简洁汇报", "采用冷浅灰底、深蓝与钴蓝，统一网格与明确对齐，状态和行动分区清楚，围绕目标、证据和行动安排页面，突出重点数据与判断，图表标签和结论层级适合投屏。"]]), { max: 8, default: 5, min: 3, key: "slides" }, true)
];
export function getCatalog(skillName: string): SkillCatalog {
  const found = catalogs.find((item) => item.skillName === skillName);
  if (!found) throw new Error(`当前做图入口或旧参数已不支持，请重新选择：${skillName}`);
  return found;
}
export function listCatalogs(): SkillCatalog[] { return [...catalogs]; }
export const listVisualCatalogs = listCatalogs;
