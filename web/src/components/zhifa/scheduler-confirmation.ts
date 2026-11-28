import type { ZhifaPlatform } from "@core/zhifa-integration-types.js";

export function schedulerConfirmation(enabled: boolean, platforms: ZhifaPlatform[]) {
  const names = platforms.map(platform => platform === "xiaohongshu" ? "小红书" : "抖音").join("、");
  return enabled ? {
    title: "启动本机定时服务",
    confirmLabel: "启动服务",
    message: `此设备将作为发布主机，在排期时段处理已审批且到期的${names}任务。启用服务后，这些任务可能提交到公开平台。`
  } : {
    title: "停止本机定时服务",
    confirmLabel: "停止服务",
    message: "此设备将暂停自动发布和回执跟踪。平台会继续处理已收到的任务，重新启动服务后，工作台会继续核对回执。"
  };
}
