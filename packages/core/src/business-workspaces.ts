import type { ProjectRecord } from "./types.js";

export const BUSINESS_WORKSPACE_NAMES = {
  research: "选题采集",
  feedback: "运营反馈",
  video: "视频制作",
  rongjing: "融景",
  products: "商品管理",
  mobile: "手机操作",
  publishing: "发布管理",
  knowledge: "知识库",
  creation: "内容创作",
} as const;

export type BusinessWorkspaceKey = keyof typeof BUSINESS_WORKSPACE_NAMES;
export type BusinessWorkspaces = Record<BusinessWorkspaceKey, ProjectRecord>;
