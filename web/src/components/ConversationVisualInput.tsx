import { useEffect, useRef, useState } from "react";
import { getNativeBridge } from "../lib/native-bridge.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export function ConversationVisualInput({ kind, onClose, onAttach }: {
  kind: "sketch" | "snapshot"; onClose: () => void; onAttach: (dataUrl: string, kind: "sketch" | "snapshot", isActive: () => boolean) => Promise<boolean>;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);
  const undo = useRef<Array<{ pixels: ImageData; ink: boolean }>>([]);
  const dialogRoot = useRef<HTMLElement | null>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [ink, setInk] = useState(false);
  const [color, setColor] = useState("#2f2f35");
  const [error, setError] = useState("");
  const [windows, setWindows] = useState<Array<{ token: string; name: string }>>([]);
  const [chosen, setChosen] = useState("");
  const [preview, setPreview] = useState("");
  function blank() {
    const ctx = canvas.current?.getContext("2d");
    if (ctx) { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, 960, 540); }
  }
  useEffect(() => {
    alive.current = true;
    dialogRoot.current?.querySelector<HTMLButtonElement>("button")?.focus();
    if (kind === "sketch") blank();
    return () => { alive.current = false; drawing.current = false; undo.current = []; if (kind === "snapshot") void getNativeBridge()?.cancelSnapshotSelection?.().catch(() => console.error("窗口快照选择取消未确认")); };
  }, [kind]);
  async function perform(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { await action(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <div className="conversation__visual-backdrop"><section ref={dialogRoot} className="conversation__visual-input" role="dialog" aria-modal="true" aria-label={kind === "sketch" ? "绘制草图" : "附加应用窗口快照"} onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
    if (event.key !== "Tab") return;
    const nodes = [...dialogRoot.current!.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled)")];
    const edge = event.shiftKey ? nodes[0] : nodes.at(-1);
    if (document.activeElement === edge) { event.preventDefault(); (event.shiftKey ? nodes.at(-1) : nodes[0])?.focus(); }
  }}>
    <header><strong>{kind === "sketch" ? "绘制草图" : "附加应用窗口快照"}</strong><button type="button" onClick={onClose}>关闭</button></header>
    <p>{kind === "sketch" ? "画一个布局或示意，附加后可在消息中说明用途。" : "选择一个应用窗口，预览后保存并附加。发送消息前，图片只保存在本机。"}</p>
    {kind === "sketch" ? <>
      <div className="conversation__visual-tools"><label>画笔颜色<input type="color" value={color} onChange={(event) => setColor(event.target.value)} /></label>
        <button type="button" disabled={busy || !undo.current.length} onClick={() => { const previous = undo.current.pop(); if (previous) { canvas.current?.getContext("2d")?.putImageData(previous.pixels, 0, 0); setInk(previous.ink); } }}>撤销</button>
        <button type="button" disabled={busy || !ink} onClick={() => { blank(); undo.current = []; setInk(false); }}>清空草图</button></div>
      <canvas ref={canvas} width={960} height={540} aria-label="草图画布" onPointerDown={(event) => {
        if (busy || event.button !== 0) return;
        const node = canvas.current!, ctx = node.getContext("2d");
        if (!ctx) { setError("当前入口无法绘制草图，请使用桌面版。"); return; }
        undo.current.push({ pixels: ctx.getImageData(0, 0, 960, 540), ink }); if (undo.current.length > 20) undo.current.shift();
        node.setPointerCapture(event.pointerId); drawing.current = true;
        const bounds = node.getBoundingClientRect(), x = (event.clientX - bounds.left) * 960 / bounds.width, y = (event.clientY - bounds.top) * 540 / bounds.height;
        ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fill(); ctx.beginPath(); ctx.moveTo(x, y);
        ctx.strokeStyle = color; ctx.lineWidth = 4; ctx.lineCap = "round"; setInk(true);
      }} onPointerMove={(event) => {
        if (!drawing.current) return;
        const node = canvas.current!, ctx = node.getContext("2d")!, bounds = node.getBoundingClientRect();
        ctx.lineTo((event.clientX - bounds.left) * 960 / bounds.width, (event.clientY - bounds.top) * 540 / bounds.height); ctx.stroke();
      }} onPointerUp={() => { drawing.current = false; }} onPointerCancel={() => { drawing.current = false; }} onLostPointerCapture={() => { drawing.current = false; }} />
    </> : <>
      <button type="button" disabled={busy} onClick={() => void perform(async () => {
        const bridge = getNativeBridge(); if (!bridge?.listSnapshotWindows) throw new Error("当前入口没有应用窗口快照能力，请使用桌面版。");
        const choices = await bridge.listSnapshotWindows();
        if (alive.current) { setWindows(choices); setChosen(""); setPreview(""); if (!choices.length) setError("未取得窗口列表，请核对系统权限或重新选择。"); }
      })}>选择应用窗口</button>
      {!!windows.length && <><WorkbenchSelect label="快照窗口" disabled={busy} value={chosen} options={[{ value: "", label: "请选择窗口" }, ...windows.map((entry) => ({ value: entry.token, label: entry.name }))]} onChange={(value) => { setChosen(value); setPreview(""); }} />
        <button type="button" disabled={busy || !chosen} onClick={() => void perform(async () => { const bridge = getNativeBridge(); if (!bridge?.captureSnapshotWindow) throw new Error("窗口快照接口不可用"); const token = chosen; setWindows([]); setChosen(""); const data = await bridge.captureSnapshotWindow(token); if (alive.current) setPreview(data); })}>读取一次快照</button></>}
      {preview && <img src={preview} alt="所选应用窗口快照预览" />}
    </>}
    {error && <p role="alert">{error}</p>}
    <footer><button type="button" disabled={busy || (kind === "sketch" ? !ink : !preview)} onClick={() => void perform(async () => {
      const data = kind === "sketch" ? canvas.current!.toDataURL("image/png") : preview;
      if (await onAttach(data, kind, () => alive.current) && alive.current) onClose();
    })}>{busy ? "正在处理…" : "保存并附加"}</button></footer>
  </section></div>;
}
