import { useEffect, useRef, useState } from "react";
import { conversationApi } from "../lib/conversation-api.js";
import { getNativeBridge } from "../lib/native-bridge.js";

export function ConversationVoice({ threadId, disabled }: { threadId: string; disabled: boolean }) {
  const [state, setState] = useState<"idle" | "connecting" | "connected">("idle");
  const [error, setError] = useState("");
  const peer = useRef<RTCPeerConnection | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const closeEvents = useRef<(() => void) | null>(null);
  const generation = useRef(0);
  const audio = useRef<HTMLAudioElement | null>(null);
  const remoteThread = useRef<string | null>(null);
  function release(endRemote = false) {
    const remote = endRemote ? remoteThread.current : null;
    if (endRemote) remoteThread.current = null;
    ++generation.current; closeEvents.current?.(); closeEvents.current = null;
    stream.current?.getTracks().forEach((track) => track.stop()); stream.current = null;
    peer.current?.close(); peer.current = null;
    if (audio.current) audio.current.srcObject = null;
    if (remote) void conversationApi.realtime(remote, "stop").catch(() => setError("语音停止尚未确认，请检查原会话状态。"));
  }
  useEffect(() => {
    setState("idle"); setError("");
    return () => {
    const id = remoteThread.current; remoteThread.current = null;
    release();
    if (id) void conversationApi.realtime(id, "stop").catch(() => console.error("工作台语音会话停止尚未确认，请检查原会话状态。"));
    };
  }, [threadId]);
  async function toggle() {
    if (state !== "idle") { const id = remoteThread.current; remoteThread.current = null; release(); setState("idle"); if (id) try { await conversationApi.realtime(id, "stop"); } catch (cause) { setError(String(cause)); } return; }
    const current = ++generation.current;
    setError(""); setState("connecting");
    try {
      const bridge = getNativeBridge();
      if (bridge?.requestMicrophone) {
        const granted = await bridge.requestMicrophone();
        if (current !== generation.current) return;
        if (!granted) { setState("idle"); return; }
      }
      if (current !== generation.current) return;
      const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (current !== generation.current) { media.getTracks().forEach((track) => track.stop()); return; }
      stream.current = media;
      const connection = new RTCPeerConnection(); peer.current = connection;
      for (const track of media.getTracks()) connection.addTrack(track, media);
      connection.createDataChannel("oai-events");
      connection.ontrack = (event) => { if (audio.current) { audio.current.srcObject = event.streams[0]; void audio.current.play().catch((cause) => setError(`语音播放失败：${String(cause)}`)); } };
      connection.onconnectionstatechange = () => { if (current === generation.current) { if (connection.connectionState === "connected") setState("connected"); else if (["failed", "closed", "disconnected"].includes(connection.connectionState)) { release(true); setState("idle"); } } };
      closeEvents.current = conversationApi.events(threadId, (event) => {
        if (current !== generation.current || event.params.threadId !== threadId) return;
        if (event.method === "thread/realtime/sdp" && typeof event.params.sdp === "string") void connection.setRemoteDescription({ type: "answer", sdp: event.params.sdp }).catch((cause) => { if (current === generation.current) { setError(String(cause)); release(true); setState("idle"); } });
        if (event.method === "thread/realtime/error") { setError(`语音会话失败：${String(event.params.message ?? "请检查账号支持情况")}`); release(true); setState("idle"); }
        if (event.method === "thread/realtime/closed") { remoteThread.current = null; release(); setState("idle"); }
      }, () => { setError("语音事件连接中断"); release(true); setState("idle"); });
      const offer = await connection.createOffer(); await connection.setLocalDescription(offer);
      if (current !== generation.current) return;
      remoteThread.current = threadId;
      await conversationApi.realtime(threadId, "start", offer.sdp);
    } catch (cause) { if (current === generation.current) { setError(cause instanceof Error ? cause.message : String(cause)); release(true); setState("idle"); } }
  }
  return <span className="conversation__voice"><button disabled={disabled || !threadId} onClick={() => void toggle()} aria-label={state==='idle'?'语音会话':state==='connecting'?'取消语音连接':'结束语音'} title="语音会话（原生实验能力，需账号支持）"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v3m-3 0h6"/></svg>{state!=='idle'&&<span>{state==='connecting'?'取消':'结束'}</span>}</button><audio ref={audio} autoPlay />{error && <small role="alert">{error}</small>}</span>;
}
