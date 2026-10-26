/** 桌面宿主报告的电脑操作状态；不包含路径、截图或连接凭据。 */
export interface ComputerUseStatus {
  available: boolean;
  enabled: boolean;
  state: "unavailable" | "off" | "permission_required" | "ready" | "error";
  accessibility: "granted" | "required" | "not_required";
  screenCapture: "granted" | "required" | "not_required";
  version?: string;
  error?: string;
}

/** 仅桌面主进程与本地服务之间传递，不由网页提供程序或参数。 */
export interface ComputerUseMcpConnection {
  command: string;
  args: string[];
  environment: Array<{ name: string; value: string }>;
}
