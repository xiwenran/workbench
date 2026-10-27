import { useCallback, useEffect, useRef, useState } from "react";
import type { RuntimeComponentId, RuntimeComponentsSnapshot } from "@core/runtime-component-types.js";
import { getNativeBridge } from "./native-bridge.js";
import { workbenchApi } from "./workbench-api.js";

export function runtimePreparing(state: string) {
  return ["downloading", "verifying", "configuring"].includes(state);
}

export function useRuntimeComponents() {
  const [snapshot, setSnapshot] = useState<RuntimeComponentsSnapshot | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<RuntimeComponentId[]>([]);
  const [dialogId, setDialogId] = useState<RuntimeComponentId | null>(null);
  const seen = useRef(new Set<string>());
  const inFlight = useRef(new Set<RuntimeComponentId>());
  const active = useRef(true);
  const revision = useRef(0);
  const accept = useCallback((next: RuntimeComponentsSnapshot, initial = false) => {
    if (!active.current) return;
    revision.current++;
    setSnapshot(next);
    setError("");
    for (const component of next.components) {
      if (!component.operationId) continue;
      const key = `${component.id}:${component.operationId}`;
      if (!seen.current.has(key) && ["downloading", "configuring", "failed"].includes(component.state)) {
        seen.current.add(key);
        if (!initial && next.mode === "light") setDialogId(component.id);
      }
    }
  }, []);
  const refresh = useCallback(async (initial = false) => {
    const started = revision.current;
    try {
      const next = await workbenchApi.runtimeComponents();
      if (started === revision.current) accept(next, initial);
    } catch {
      if (active.current) setError("组件状态未能读取，请重试。");
    }
  }, [accept]);
  useEffect(() => {
    active.current = true;
    const unsubscribe = getNativeBridge()?.onRuntimeComponentsChanged?.((next) => accept(next));
    void refresh(true);
    return () => { active.current = false; unsubscribe?.(); };
  }, [accept, refresh]);
  useEffect(() => {
    if (getNativeBridge()?.onRuntimeComponentsChanged || !snapshot?.components.some((item) => runtimePreparing(item.state))) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => { await refresh(); if (!stopped) timer = setTimeout(() => void poll(), 1500); };
    timer = setTimeout(() => void poll(), 1500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [snapshot, error, refresh]);
  const prepare = useCallback(async (id: RuntimeComponentId) => {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    setPending([...inFlight.current]);
    setError("");
    const started = revision.current;
    try {
      const component = await workbenchApi.prepareRuntimeComponent(id);
      if (active.current) {
        if (started === revision.current) {
          revision.current++;
          setSnapshot((current) => current ? { ...current, components: current.components.map((item) => item.id === id ? component : item) } : current);
        }
        if (component.operationId && !seen.current.has(`${id}:${component.operationId}`)) {
          seen.current.add(`${id}:${component.operationId}`);
          if (runtimePreparing(component.state)) setDialogId(id);
        }
        await refresh();
      }
    } catch {
      if (active.current) setError("组件准备请求未能完成，请重试。");
    } finally {
      inFlight.current.delete(id);
      if (active.current) setPending([...inFlight.current]);
    }
  }, [refresh]);
  return { snapshot, error, pending, dialogId, refresh, prepare, closeDialog: () => setDialogId(null) };
}
export type RuntimeComponentsController = ReturnType<typeof useRuntimeComponents>;
