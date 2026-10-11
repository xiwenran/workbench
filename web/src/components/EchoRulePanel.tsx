import { useEffect, useRef, useState } from "react";
import type { EchoRulePackage, EchoRuleStatus } from "@core/echo-rule-package.js";
import { echoApi, type EchoRuleSourceCheck, type EchoRuntimeStatus, type EchoHookPackageStatus } from "../lib/echo-api.js";

const trustLabels = { managed: "托管信任", trusted: "已信任", untrusted: "未信任", modified: "内容已变化", unknown: "未知" };
const eventLabels: Record<string, string> = { preToolUse: "使用工具前", permissionRequest: "请求权限时", postToolUse: "使用工具后", preCompact: "压缩上下文前", postCompact: "压缩上下文后", sessionStart: "会话开始", sessionEnd: "会话结束", userPromptSubmit: "提交消息时", subagentStart: "子任务开始", subagentStop: "子任务结束", stop: "回复结束", interrupt: "任务中断" };
export function EchoRulePanel({ directories = [] }: { directories?: { cwd: string; name: string }[] }) {
  const [status, setStatus] = useState<EchoRuleStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState<EchoRuleSourceCheck | null>(null);
  const [checkedSync, setCheckedSync] = useState<Awaited<ReturnType<typeof echoApi.checkSynchronization>> | null>(null);
  const [checkedMatrix, setCheckedMatrix] = useState<Awaited<ReturnType<typeof echoApi.checkMatrix>> | null>(null);
  const [checkedHooks, setCheckedHooks] = useState<Awaited<ReturnType<typeof echoApi.checkHookSource>> | null>(null);
  const [pack, setPack] = useState<EchoRulePackage | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [cwd, setCwd] = useState(directories[0]?.cwd ?? "");
  const [runtime, setRuntime] = useState<EchoRuntimeStatus | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState("");
  const [hookStatus, setHookStatus] = useState<EchoHookPackageStatus | null>(null);
  const [hookBusy, setHookBusy] = useState(false);
  const [hookError, setHookError] = useState("");
  const runtimeSequence = useRef(0);
  const hookSequence = useRef(0);
  const availableCwd = directories.some((directory) => directory.cwd === cwd) ? cwd : "";
  useEffect(() => {
    ++runtimeSequence.current; setRuntime(null); setRuntimeError(""); setRuntimeBusy(false);
    return () => { ++runtimeSequence.current; };
  }, [availableCwd]);
  async function inspectRuntime() {
    if (!availableCwd || runtimeBusy) return;
    const sequence = ++runtimeSequence.current;
    setRuntimeBusy(true); setRuntimeError(""); setRuntime(null);
    try {
      const result = await echoApi.runtimeStatus(availableCwd);
      if (sequence === runtimeSequence.current) setRuntime(result);
    } catch (reason) {
      if (sequence === runtimeSequence.current) setRuntimeError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (sequence === runtimeSequence.current) setRuntimeBusy(false); }
  }

  useEffect(() => {
    let active = true;
    echoApi.status().then((next) => { if (active) setStatus(next); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    const sequence = ++hookSequence.current;
    echoApi.hookStatus().then((next) => { if (active && sequence === hookSequence.current) setHookStatus(next); })
      .catch((reason: unknown) => { if (active && sequence === hookSequence.current) setHookError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; ++hookSequence.current; };
  }, []);

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError("");
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  async function runHooks(operation: () => Promise<EchoHookPackageStatus>) {
    setCheckedHooks(null);
    const sequence = ++hookSequence.current;
    setHookBusy(true); setHookError("");
    try { const next = await operation(); if (sequence === hookSequence.current) setHookStatus(next); }
    catch (reason) { if (sequence === hookSequence.current) setHookError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (sequence === hookSequence.current) setHookBusy(false); }
  }
  const snapshot = status?.snapshot;
  const completeRules = status?.scope === "codex-rules";
  const currentError = error || status?.error;
  const validPackage = Boolean(snapshot && !status?.error);
  const displayedPack = pack?.sha256 === snapshot?.sha256 ? pack : null;

  return <section className="echo-rule-panel" aria-label="Echo 规则设置">
    <p>读取完整 Echo Codex 规则，保存为固定版本。个人约定和执行机制均保留；Skills 在「技能管理」中管理。</p>
    <div className="echo-rule-panel__actions">
      <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(async () => {
        const next = await echoApi.readSource(); setStatus(next); setChecked(null); setCheckedMatrix(null); setPack(null); setExpanded(false);
      })}>读取来源</button>
      <button type="button" className="ghost-button" disabled={busy || hookBusy} onClick={() => void run(async () => {
        setChecked(null); setCheckedSync(null); setCheckedHooks(null); setCheckedMatrix(null);
        const [source, sync, checks, matrix] = await Promise.all([echoApi.checkSource(), echoApi.checkSynchronization(), hookStatus?.selectedSha256 ? echoApi.checkHookSource() : Promise.resolve(null), echoApi.checkMatrix()]);
        setChecked(source); setCheckedSync(sync); setCheckedHooks(checks); setCheckedMatrix(matrix);
      })}>检查来源更新</button>
    </div>
    {currentError && <p role="alert">{currentError}。{snapshot ? "下方是上次成功读取的版本，尚未确认本次来源。" : "尚无可用版本，请显式读取来源。"}</p>}
    <dl className="echo-rule-panel__metadata">
      <dt>来源</dt><dd>{status?.sourcePath || "状态尚未读取"}</dd>
      <dt>已选版本（SHA-256）</dt><dd>{snapshot?.sha256 || "尚未读取来源"}</dd>
      <dt>字节数</dt><dd>{snapshot ? snapshot.bytes : "—"}</dd>
      <dt>读取时间</dt><dd>{snapshot?.readAt || "—"}</dd>
      <dt>使用状态</dt><dd>{status?.enabled ? "已启用" : "未启用"}</dd>
      <dt>规则加载范围</dt><dd>{snapshot ? completeRules ? "通用核与 Codex 机制" : "通用核（原版本）" : "尚未读取来源"}</dd>
    </dl>
    {checked && <div className="echo-rule-panel__source-check" role="status">
      <p>{checked.changed ? "来源与已选版本不同。点击「读取来源」才会选择新版本，已有会话继续保留原版本。" : "来源与已选版本一致。"}</p>
      <p>本次检查 SHA-256：{checked.sha256}；字节数：{checked.bytes}</p>
      {checkedSync && <p>{checkedSync.consistent ? "双端通用约定一致。" : "双端通用约定存在差异，请在规则来源处理后重新核对。"}</p>}
      {checkedMatrix && <p>{checkedMatrix.state === "passed" ? `矩阵声明的 ${checkedMatrix.checkedRules} 项规则验证通过。` : "规则引用、矩阵或映射配置存在差异，请在规则来源处理。"}本次核对声明的验证项与机制引用，语义是否等效仍需人工判断。</p>}
      {!!checkedMatrix?.relationshipChecks?.length && <p>机制引用基础核对：{checkedMatrix.relationshipChecks.filter(check => check.state === "passed").length}／{checkedMatrix.relationshipChecks.length} 项通过。</p>}
      {!!checkedMatrix?.engineeringChecks?.length && <><p>工程来源注册核对：{checkedMatrix.engineeringChecks.filter(check => check.state === "passed").length}／{checkedMatrix.engineeringChecks.length} 项通过。来源注册不代表图言执行检查已触发。</p>{checkedMatrix.engineeringChecks.filter(check => check.state === "attention").map(check => <p key={check.id}>{check.detail}</p>)}</>}
      {!!checkedMatrix?.workflowChecks?.length && <><p>流程关系核对：{checkedMatrix.workflowChecks.filter(check => check.state === "passed").length}／{checkedMatrix.workflowChecks.length} 项通过。完整执行流程仍按项验收。</p>{checkedMatrix.workflowChecks.filter(check => check.state === "attention").map(check => <p key={check.id}>{check.detail}</p>)}</>}
      {!!checkedMatrix?.policyChecks?.length && <p>规则边界核对：{checkedMatrix.policyChecks.filter(check => check.state === "passed").length}／{checkedMatrix.policyChecks.length} 项通过。仅核对来源声明，不授予模型或知识库写入权限。</p>}
      {checkedMatrix?.registryConfig && <p>来源登记核对：{checkedMatrix.registryConfig.checks.filter(check => check.state === "passed").length}／{checkedMatrix.registryConfig.checks.length} 项通过。{checkedMatrix.registryConfig.activeProjects} 个在役项目、{checkedMatrix.registryConfig.codexSkills} 个 Codex 可见技能声明。其他项目文件与技能挂载未读取，{checkedMatrix.registryConfig.unverifiedReferences} 个范围外引用未核验。</p>}
      {checkedMatrix?.routeConfig && <p>知识库映射配置：{checkedMatrix.routeConfig.state === "passed" ? "通过" : "存在差异"}，{checkedMatrix.routeConfig.approvedArticles} 个允许页面、{checkedMatrix.routeConfig.mappings} 条映射、{checkedMatrix.routeConfig.zones} 个同步区声明。目标正文与同步区未读取，不代表已同步。</p>}
      {!!checkedMatrix?.issues.length && <ul>{checkedMatrix.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
      {checkedHooks?.selectedSha256 === hookStatus?.selectedSha256 && checkedHooks && <p>{checkedHooks.changed ? `执行检查来源有 ${checkedHooks.files.filter(file => file.changed).length} 项变化，当前版本保持不变。` : "执行检查来源与固定版本一致。"}</p>}
    </div>}
    <label className="echo-rule-panel__toggle">
      <input type="checkbox" checked={status?.enabled ?? false} disabled={busy || !status || (!status.enabled && !validPackage)}
        onChange={(event) => { const enabled = event.target.checked; void run(async () => setStatus(await echoApi.setEnabled(enabled))); }} />
      {completeRules ? "在新会话使用 Echo 规则" : "在新会话使用通用规则"}
    </label>
    {!snapshot && <p className="muted">成功读取有效版本后才能开启。关闭时继续使用原有 Codex 行为。</p>}
    <p className="muted">规则用于新创作会话、内容做图与文字任务；已有会话保留原版本。完整规则加载与各项功能可用分别核验，微信、工作流程和执行检查的接入仍在施工。</p>
    {snapshot && <details open={expanded} onToggle={(event) => {
      const open = event.currentTarget.open; setExpanded(open);
      if (open && !displayedPack && !busy) void run(async () => setPack(await echoApi.package(snapshot.sha256)));
    }}>
      <summary>查看已选版本正文（只读）</summary>
      {completeRules ? <p>运行时加载以下完整原文，并附图言实际工具与授权说明。</p>
        : <p>原版本仅载入通用核字节范围：{snapshot.sections.commonKernel.startByte}–{snapshot.sections.commonKernel.endByte}（结束位置不含）。Codex 机制字节范围：{snapshot.sections.desktopMechanism.startByte}–{snapshot.sections.desktopMechanism.endByte}，仅供查看。重新读取来源后，新会话改用完整规则。</p>}
      {displayedPack ? <pre aria-label="Echo 版本全文"><code>{displayedPack.content}</code></pre> : <p className="muted">{busy ? "正在读取版本正文…" : "展开时读取已保存版本正文。"}</p>}
    </details>}
    <section aria-label="执行检查（Hooks）">
      <h3>执行检查（Hooks）</h3>
      <p>从本机 Echo 导入已审版本，用于新创作会话、内容做图与文字任务。</p>
      <button type="button" className="ghost-button" disabled={busy || hookBusy} onClick={() => void runHooks(echoApi.importHooks)}>从本机 Echo 导入已审执行检查</button>
      <button type="button" className="ghost-button" disabled={busy || hookBusy} onClick={() => void runHooks(echoApi.hookStatus)}>刷新执行检查状态</button>
      {hookBusy && <p role="status">正在更新执行检查…</p>}
      {hookError && <p role="alert">{hookError}。本次状态未确认，请重新导入或检查状态。</p>}
      <dl className="echo-rule-panel__metadata">
        <dt>执行检查版本</dt><dd>{hookStatus?.selectedSha256 ? hookStatus.selectedSha256.slice(0, 12) : "尚未导入"}</dd>
        <dt>准备状态</dt><dd>{hookError ? "状态未确认" : hookStatus ? (hookStatus.available ? "已准备" : hookStatus.unavailableReason || "尚未准备") : "正在读取"}</dd>
        <dt>用于新会话</dt><dd>{hookError ? "状态未确认" : hookStatus?.enabled ? "已开启" : "已关闭"}</dd>
      </dl>
      <label className="echo-rule-panel__toggle">
        <input aria-label="在新会话使用执行检查" type="checkbox" checked={!hookError && (hookStatus?.enabled ?? false)} disabled={hookBusy || !!hookError || !hookStatus || (!hookStatus.enabled && !hookStatus.available)}
          onChange={(event) => { const enabled = event.target.checked; void runHooks(() => echoApi.setHooksEnabled(enabled)); }} />
        在新会话使用执行检查
      </label>
      <p className="muted">导入、更新与启停仅影响新会话，旧会话保留原绑定。工作流程包增加文件修改、派发判定和捕获提醒；未适配项保持关闭。当前仅在 macOS 启用，Windows 适配与实机验证后开放。</p>
      {hookStatus && <p className="muted">{hookStatus.limitation}</p>}
      {hookStatus && <div aria-label="执行检查范围">
        {(["current", "pending", "closed"] as const).map((state) => {
          const entries = hookStatus.checks.filter((check) => check.state === state);
          return <section key={state} aria-label={{ current: "当前检查", pending: "待处理检查", closed: "已关闭检查" }[state]}>
            <h4>{{ current: "当前检查", pending: "待处理", closed: "已关闭" }[state]}</h4>
            {entries.length ? <ul>{entries.map((check) => <li key={check.id}>{check.label}{check.reason ? `：${check.reason}` : ""}</li>)}</ul> : <p className="muted">暂无</p>}
          </section>;
        })}
      </div>}
      <h4>查看工程发现状态</h4>
      <p className="muted">原生发现与信任不等于已触发。此处显示全局发现状态；「未信任」不代表新会话的执行检查失败，会话在创建时绑定启用版本。</p>
      <label className="field-label">工程／项目目录<select aria-label="执行检查目录" value={availableCwd} onChange={(event) => setCwd(event.target.value)}>
        <option value="">选择工程或项目目录</option>
        {directories.map((directory) => <option key={directory.cwd} value={directory.cwd}>{directory.name} · {directory.cwd}</option>)}
      </select></label>
      <button type="button" className="ghost-button" disabled={!availableCwd || runtimeBusy} onClick={() => void inspectRuntime()}>检查运行状态</button>
      {!directories.length && <p className="muted">请先登记工程目录或创建项目。</p>}
      {runtimeBusy && <p role="status">正在检查运行状态…</p>}
      {runtimeError && <p role="alert">{runtimeError}</p>}
      {runtime && <div aria-label="执行检查结果">
        <p>检查目录：{runtime.cwd}</p>
        {!runtime.hooks.length && <p>未发现原生执行检查。</p>}
        {runtime.errors.map((entry, index) => <p role="alert" key={`error-${index}`}>错误：{entry.message} · {entry.path}</p>)}
        {runtime.warnings.map((warning, index) => <p key={`warning-${index}`}>警告：{warning}</p>)}
        {runtime.hooks.map((hook, index) => <article key={`${hook.sourcePath}-${hook.eventName}-${index}`}>
          <h4>{eventLabels[hook.eventName] ?? hook.eventName}</h4>
          <p>来源：{hook.sourcePath}（{hook.source}）</p>
          <p>{hook.enabled ? "已启用" : "未启用"} · {hook.isManaged ? "托管检查" : "本地检查"} · 信任：{trustLabels[hook.trustStatus]}</p>
          <details><summary>查看内容摘要</summary><code>{hook.currentHash}</code></details>
        </article>)}
      </div>}
    </section>
  </section>;
}
