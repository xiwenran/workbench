import { useState } from "react";
import { WorkbenchModal } from "./WorkbenchModal.js";

export function ConnectionGuide({ service, available, onCheck }: { service: "飞书" | "GitHub"; available: boolean; onCheck: () => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const lark = service === "飞书";
  // 优先复用本机已有应用；不要默认 --new，避免开放平台新建默认名带上账号名。
  const setup = "lark-cli config init";
  const setupNew = "lark-cli config init --new";
  const login = lark ? 'lark-cli auth login --scope "docx:document:readonly"' : "gh auth login --hostname github.com --web --git-protocol https --skip-ssh-key";
  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); setNotice("命令已复制。打开终端，粘贴并按回车，再按提示完成授权。"); }
    catch { setNotice("无法访问剪贴板，请选中下方命令复制到终端。"); }
  }
  return <><button className="primary-button" onClick={() => { setStep(0); setNotice(""); setOpen(true); }}>开始连接</button>
    {open && <WorkbenchModal label={`连接${service}`} onClose={() => setOpen(false)}>
      <p className="muted">{step + 1} / 3 · {step === 0 ? "准备连接" : step === 1 ? "登录授权" : "检查结果"}</p>
      {step === 0 && <>
        <p>{lark ? "连接后可检查飞书授权状态。文档访问受账号权限限制；当前不在工作台中新建或修改飞书知识库。" : "读取账号可访问的仓库，并关联本地项目。关联只保存对应关系，不会上传文件或备份。"}</p>
        {!available && <p role="alert">尚未检测到{service}连接工具，请先完成下方准备，再检查状态。</p>}
        {lark ? <><p>若本机已配置过飞书应用，可直接进入下一步登录，无需再创建应用。</p><p>仅在从未配置过时，才在终端运行下方命令。命令会打开网页；优先选择已有应用。无需在工作台填写应用密码。</p><a href="https://open.feishu.cn/" target="_blank" rel="noopener noreferrer">打开飞书开放平台</a><p>若终端提示找不到 lark-cli，先按官方安装说明准备工具。</p><a href="https://github.com/larksuite/cli" target="_blank" rel="noopener noreferrer">打开飞书连接工具安装说明</a><pre className="connection-guide__command">{setup}</pre><button className="ghost-button" onClick={() => void copy(setup)}>复制首次准备命令</button><p className="muted">已有应用配置请跳过本步，直接点「开始登录授权」。</p><p className="muted">只有确认必须新建应用时才使用 <code>{setupNew}</code>；创建页请手动改成不含个人姓名的应用名，避免默认带上账号名。</p></> : <><p>{available ? "已检测到 GitHub 连接工具，可进入下一步授权。" : "先安装 GitHub 官方连接工具，然后在终端运行下一步的登录命令。"}</p><a href="https://cli.github.com/" target="_blank" rel="noopener noreferrer">打开 GitHub 官方安装页面</a></>}
      </>}
      {step === 1 && <><p>在电脑的终端粘贴命令，打开提示的登录网页，核对账号与授权范围后自行确认。</p><pre className="connection-guide__command">{login}</pre><button className="ghost-button" onClick={() => void copy(login)}>复制登录命令</button><p className="muted">{lark ? "本次请求文档只读权限；复用已有应用时只需完成用户登录。" : "登录由 GitHub 官方工具处理，会保存本机登录并将 Git 协议设为 HTTPS。请核对授权页列出的权限。"}</p></>}
      {step === 2 && <><p>完成网页授权后，点击检查连接。检查通过后可返回连接卡片。</p><button className="primary-button" disabled={busy} onClick={() => { setBusy(true); setNotice(""); void onCheck().then(ok => setNotice(ok ? "连接检查通过。可关闭弹窗继续。" : "连接未通过检查，请确认终端授权已完成。可返回上一步重试，或关闭弹窗查看连接卡片的具体提示。")).catch(() => setNotice("连接未能确认，请查看卡片提示后重试。")).finally(() => setBusy(false)); }}>{busy ? "正在检查…" : "检查连接结果"}</button></>}
      {notice && <p role="status">{notice}</p>}
      <div className="settings-service-actions">{step > 0 && <button className="ghost-button" disabled={busy} onClick={() => { setStep(step - 1); setNotice(""); }}>上一步</button>}{step < 2 && <button className="primary-button" onClick={() => { setStep(step + 1); setNotice(""); }}>{step === 0 ? "开始登录授权" : "我已完成授权"}</button>}</div>
    </WorkbenchModal>}
  </>;
}
