import { useEffect, useRef, useState } from "react";
import type { ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";
export type { ZhifaWorkspaceState } from "@core/zhifa-integration-types.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";

export const createZhifaWorkspace = (): ZhifaWorkspaceState => ({ schemaVersion: 1, sourceIds: [], activeTopic: "", selectedNoteKey: "", accounts: [], windows: [{ start: "06:00", end: "08:00" }], intervalMin: 30, startDate: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), assignments: {}, topicOverrides: {}, noteDrafts: {} });
type Store = { state: ZhifaWorkspaceState; saved: string; revision: number; queue: Promise<void>; failed: boolean; retired: boolean };
export const ZHIFA_WORKSPACE_RESTORED = "tuyan:zhifa-workspace-restored";

/** 每个项目独立串行保存；项目切换不会取消已排队的本项目保存，也不会写入新项目。 */
export function useZhifaWorkspaceState(projectId: string | null) {
  const api = getWorkbenchApi();
  const [state, setState] = useState(createZhifaWorkspace);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [readAttempt, setReadAttempt] = useState(0);
  const stores = useRef(new Map<string, Store>());
  const loadedProject = useRef<string | null>(null);
  const active = useRef(projectId);
  active.current = projectId;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setNotice(""); }, [projectId]);
  useEffect(() => {
    const restored = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: unknown; revision?: unknown }>).detail;
      if (!detail || typeof detail.projectId !== "string" || detail.projectId !== active.current || typeof detail.revision !== "number" || !Number.isSafeInteger(detail.revision) || detail.revision < 0) return;
      const previous = stores.current.get(detail.projectId);
      if (previous) previous.retired = true;
      stores.current.delete(detail.projectId);
      loadedProject.current = null; setReady(false); setSaving(false);
      setNotice("项目工作草稿已恢复，原窗口未提交的编辑已停止保存。");
      setReadAttempt((value) => value + 1);
    };
    window.addEventListener(ZHIFA_WORKSPACE_RESTORED, restored);
    return () => window.removeEventListener(ZHIFA_WORKSPACE_RESTORED, restored);
  }, []);
  useEffect(() => {
    let live = true;
    loadedProject.current = null;
    setReady(false); setError(""); setState(createZhifaWorkspace()); setSaving(false);
    if (!projectId) return;
    const cached = stores.current.get(projectId);
    if (cached) { loadedProject.current = projectId; setState(cached.state); setReady(true); if (cached.failed) setError("此项目工作草稿保存失败，修改保留在当前窗口，请重试保存。"); return; }
    void api.getZhifaWorkspaceState(projectId).then((value) => {
      if (!live) return;
      const next = value.state ?? createZhifaWorkspace();
      stores.current.set(projectId, { state: next, saved: JSON.stringify(next), revision: value.revision, queue: Promise.resolve(), failed: false, retired: false });
      loadedProject.current = projectId;
      setState(next); setReady(true);
    }).catch((cause) => { if (live) setError(`读取项目工作草稿失败：${cause instanceof Error ? cause.message : String(cause)}`); });
    return () => { live = false; };
  }, [projectId, api, readAttempt]);
  function enqueue(id: string, store: Store) {
    if (mounted.current && active.current === id) setSaving(true);
    store.queue = store.queue.then(async () => {
      if (store.retired) return;
      const serialized = JSON.stringify(store.state);
      if (serialized === store.saved) return;
      const value = await api.saveZhifaWorkspaceState(id, store.revision, store.state);
      if (store.retired) return;
      store.revision = value.revision; store.saved = serialized; store.failed = false;
      if (mounted.current && active.current === id) setError("");
    }).catch((cause) => {
      if (store.retired) return;
      store.failed = true;
      if (mounted.current && active.current === id) setError(`工作草稿未保存：${cause instanceof Error ? cause.message : String(cause)}。修改仍保留在当前窗口。`);
    }).finally(() => { if (!store.retired && stores.current.get(id) === store && mounted.current && active.current === id) setSaving(false); });
  }
  function update(patch: Partial<ZhifaWorkspaceState> | ((value: ZhifaWorkspaceState) => ZhifaWorkspaceState)) {
    if (!projectId || !ready || loadedProject.current !== projectId) return;
    const store = stores.current.get(projectId);
    if (!store) return;
    store.state = typeof patch === "function" ? patch(store.state) : { ...store.state, ...patch };
    setState(store.state); enqueue(projectId, store);
  }
  function retry() { const store = projectId ? stores.current.get(projectId) : undefined; if (projectId && store) enqueue(projectId, store); else setReadAttempt((value) => value + 1); }
  return { state, ready: ready && loadedProject.current === projectId, saving, error, notice, update, retry };
}
