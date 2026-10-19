import { useState } from "react";
import { CLOUD_PUBLISHER_RELEASE, getCloudPublisherInstallation } from "@core/cloud-publisher-install.js";
import { getNativeBridge } from "../lib/native-bridge.js";

export function CloudPublisherInstall({ downloadBaseUrl = CLOUD_PUBLISHER_RELEASE.downloadBaseUrl }: { downloadBaseUrl?: string | null } = {}) {
  const installation = getCloudPublisherInstallation(downloadBaseUrl);
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  async function copyInstructions() {
    if (!installation.ready || copying) return;
    setCopying(true); setNotice(""); setError("");
    try {
      const native = getNativeBridge();
      if (native?.copyCloudPublisherInstallInstructions) await native.copyCloudPublisherInstallInstructions();
      else {
        if (!navigator.clipboard?.writeText) throw new Error("当前环境无法访问剪贴板，请展开安装说明并手动复制。");
        await navigator.clipboard.writeText(installation.instructions);
      }
      setNotice("安装指令已复制，粘贴给云助理即可。复制操作未启用发布。");
    } catch (cause) {
      setError(cause instanceof Error ? `复制未完成：${cause.message}` : "复制未完成，请展开安装说明并手动复制。");
    } finally { setCopying(false); }
  }
  return <section className="settings-card zf-settings-card zf-cloud-install" aria-label="云端发布助手安装">
    <h3>云端发布助手安装</h3>
    <p className="zf-intro">把安装说明发送给 Grokbot 等云助理，由它下载程序并安装到 Linux 云电脑。笔记继续在本地制作，云电脑负责上传与定时发布。</p>
    <dl className="zf-meta"><dt>运行版本</dt><dd>v{CLOUD_PUBLISHER_RELEASE.version} ({CLOUD_PUBLISHER_RELEASE.commit.slice(0, 7)})</dd><dt>支持电脑</dt><dd>Linux · Intel/AMD 与 ARM</dd><dt>发布平台</dt><dd>小红书</dd></dl>
    {!installation.ready && <p className="zf-intro" role="status">运行包已准备，下载入口尚未开放。当前可预览说明，入口开放后可复制完整安装指令。</p>}
    <div className="zf-actions"><button type="button" className="zf-primary" disabled={!installation.ready || copying} onClick={() => void copyInstructions()}>{copying ? "正在复制…" : "复制安装指令"}</button></div>
    <details><summary>预览安装说明</summary><label className="zf-field"><span className="zf-muted">安装说明不包含本机密钥、账号配置或项目内容。</span><textarea aria-label="云端助手安装说明" className="zf-cloud-instructions" readOnly rows={14} spellCheck={false} value={installation.instructions} /></label></details>
    <p className="zf-intro">首次配置在云电脑完成。安装后先检查服务，确认账号和唯一发布主机后再开启发布。</p>
    {notice && <p className="zf-feedback" role="status">{notice}</p>}{error && <p className="zf-feedback zf-error" role="alert">{error}</p>}
  </section>;
}
