/** Browser-safe release metadata. No local settings or credentials enter the handoff. */
const RELEASE_DOWNLOAD_BASE_URL = "https://github.com/xiwenran/zhifa-downloads/releases/download/linux-agent-preview-20261019";

export const CLOUD_PUBLISHER_RELEASE = {
  version: "2.3.2",
  commit: "c7bc37f8c2a5c8cebd55779e6f285f789ad07b84",
  downloadBaseUrl: RELEASE_DOWNLOAD_BASE_URL as string | null, // Public assets explicitly approved and verified without GitHub credentials.
  installerSha256: "eed7e70fececd00f2cf3ebf334ccc4488476c6c4ccac2ef545b437c0946db2a6",
  packages: {
    x64: { filename: "zhifa-linux-x64-v2.3.2-c7bc37f.tar.gz", sha256: "4150cdfd1bd43b4dd4687fbd7ef2d31718db50c476fd8566c6f7422493d1f7af" },
    arm64: { filename: "zhifa-linux-arm64-v2.3.2-c7bc37f.tar.gz", sha256: "3242913f2cea36a673b8178c7dd2c8ecfbdf94d04105a4815b9ca87f9ffecc08" },
  },
} as const;

export function getCloudPublisherInstallation(downloadBaseUrl = CLOUD_PUBLISHER_RELEASE.downloadBaseUrl): { ready: boolean; instructions: string } {
  if (downloadBaseUrl !== null && downloadBaseUrl !== RELEASE_DOWNLOAD_BASE_URL) throw new Error("云端安装下载地址不属于当前固定版本。");
  const release = CLOUD_PUBLISHER_RELEASE;
  const url = (name: string) => downloadBaseUrl ? `${downloadBaseUrl}/${name}` : `【下载入口待开放：${name}】`;
  return {
    ready: downloadBaseUrl !== null,
    instructions: `${downloadBaseUrl ? "" : "安装说明预览：下载入口尚未开放，当前无法直接下载安装。\n\n"}请在你能执行命令的 Linux 云电脑上安装知发云端发布服务。

版本：v${release.version} (${release.commit.slice(0, 7)})
完整构建提交：${release.commit}

请先检测 Linux 架构：Intel/AMD 对应 x64，ARM 对应 arm64。本服务自带运行环境，不需要源码仓库权限。

获取安装说明、安装器和校验清单：
${url("cloud-install.md")}
${url("install-linux.sh")}
${url("SHA256SUMS")}

只下载对应架构的运行包：
x64：${url(release.packages.x64.filename)}
SHA256：${release.packages.x64.sha256}
arm64：${url(release.packages.arm64.filename)}
SHA256：${release.packages.arm64.sha256}
安装器 SHA256：${release.installerSha256}

下载后以这里固定的 SHA256 校验运行包和安装器，校验通过再按 cloud-install.md 使用 install-linux.sh 安装。安装参数使用上面的版本、完整构建提交、实际下载文件路径及对应 SHA256。校验失败时停止并报告错误。

先只启动服务，检查 3210 端口和 /api/status 的版本；安装成功与发布启用分开汇报。已有安装、配置和发布历史应保留。

本服务负责读取飞书中已准备好的笔记，上传至蚁小二、按排期发布到小红书并回写状态。首次配置所需的飞书、蚁小二、任务表绑定及账号白名单，请先列出缺项；凭据通过云电脑的秘密变量或接收方配置保存，回执只显示是否已配置。云发布的 clientId 留空。

如需小红书图文挂商品卡，当前固定的 Linux 云端包仍按原有发布功能安装。挂卡请使用已支持商品卡的日用工作台：在工作台 AI 会话说明笔记、发布账号、时间和商品，或让同机的 Codex 桌面端通过运行中的工作台调用发布 Skill。两种入口都在原发布预览显示商品卡，确认后写入飞书「小红书挂车规格ID」，再沿用原有发布放行。按目标账号可挂列表核对商品和规格，拿不准先确认。已有排期补挂目前没有通用入口，须单条受控处理。需要挂卡的任务应交给支持挂卡的发布主机。

等待我确认后再启用发布；启用前确认同一飞书任务表只有一台发布主机。完成后报告安装目录、实际版本、服务状态和未完成的配置项。`,
  };
}
