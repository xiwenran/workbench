export const SIDEBAR_MODULES = {
  "content-creation": "图片创作",
  video: "视频制作",
  rongjing: "图文合成",
  zhifa: "发布排期",
  "mobile-douyin": "抖音草稿",
  products: "商品管理",
  research: "运营数据",
  knowledge: "知识库",
  history: "创作记录",
  skills: "扩展技能"
} as const;

export type SidebarModule = keyof typeof SIDEBAR_MODULES;

/** 对外开放且可在侧栏显示/隐藏的模块清单（不含已下线的抖音草稿与仅自用的视频 UI）。 */
export const VISIBLE_SIDEBAR_MODULES: readonly SidebarModule[] = [
  "content-creation",
  "rongjing",
  "zhifa",
  "products",
  "research",
  "knowledge",
  "history",
  "skills"
] as const;

export function isSidebarModule(value: unknown): value is SidebarModule {
  return typeof value === "string" && Object.hasOwn(SIDEBAR_MODULES, value);
}
