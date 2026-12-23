export const SIDEBAR_MODULES = {
  rongjing: "笔记制作",
  zhifa: "发布管理",
  products: "商品与网盘",
  research: "运营数据",
} as const;

export type SidebarModule = keyof typeof SIDEBAR_MODULES;

/** 对外开放且可在侧栏显示/隐藏的业务模块清单（AI 对话与设置常驻）。 */
export const VISIBLE_SIDEBAR_MODULES: readonly SidebarModule[] = [
  "rongjing",
  "zhifa",
  "products",
  "research",
] as const;

export function isSidebarModule(value: unknown): value is SidebarModule {
  return typeof value === "string" && Object.hasOwn(SIDEBAR_MODULES, value);
}
