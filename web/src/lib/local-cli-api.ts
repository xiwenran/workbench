import { useEffect, useSyncExternalStore } from "react";

export type LocalCliId = "codex" | "agy" | "grok";
export type LocalCliExecutionMode = "plan" | "auto";
export type LocalCliClientStatus = "ready" | "needs_login" | "not_installed" | "probe_timeout";

export interface LocalCliModelInfo {
  id: string;
  label: string;
  defaultEffort?: string | null;
  efforts?: string[];
}

export interface LocalCliPermissionOption {
  id: string;
  label: string;
  description: string;
}

export interface LocalCliClientInfo {
  id: LocalCliId;
  label: string;
  status: LocalCliClientStatus;
  version?: string | null;
  loginCommand: string;
  skillsDir?: string | null;
  detail?: string | null;
  defaultModel?: string | null;
  models?: LocalCliModelInfo[];
  permissionModes?: LocalCliPermissionOption[];
}

export interface LocalCliStatusSnapshot {
  ok: boolean;
  activeCli: LocalCliId | null;
  executionMode?: LocalCliExecutionMode;
  clients: LocalCliClientInfo[];
}

export const LOCAL_CLI_STATUS_LABEL: Record<LocalCliClientStatus, string> = {
  ready: "已就绪",
  needs_login: "待登录",
  not_installed: "未安装",
  probe_timeout: "检查超时",
};

export const LOCAL_CLI_EXECUTION_MODE_LABEL: Record<LocalCliExecutionMode, string> = {
  plan: "只读规划",
  auto: "工作区自动执行",
};

const DEFAULT_LOGIN_COMMANDS: Record<LocalCliId, string> = {
  codex: "codex login",
  agy: "agy login",
  grok: "grok login",
};

async function requestLocalCli<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => null) as { error?: string; code?: string } | null;
  if (!response.ok) {
    const err = new Error(payload?.error || `请求失败（${response.status}）`) as Error & { status?: number; code?: string };
    err.status = response.status;
    err.code = payload?.code;
    throw err;
  }
  return payload as T;
}

function normalizeSnapshot(raw: LocalCliStatusSnapshot): LocalCliStatusSnapshot {
  const clients: LocalCliClientInfo[] = Array.isArray(raw.clients)
    ? raw.clients.map(item => ({
        ...item,
        loginCommand: item.loginCommand || DEFAULT_LOGIN_COMMANDS[item.id] || `${item.id} login`,
      }))
    : [];
  const activeCli: LocalCliId | null =
    raw.activeCli === "codex" || raw.activeCli === "agy" || raw.activeCli === "grok"
      ? raw.activeCli
      : null;
  return {
    ok: Boolean(raw.ok),
    activeCli,
    ...(raw.executionMode ? { executionMode: raw.executionMode } : {}),
    clients,
  };
}

export const localCliApi = {
  status: async (refresh = false): Promise<LocalCliStatusSnapshot> => {
    const data = await requestLocalCli<LocalCliStatusSnapshot>(
      "GET",
      refresh ? "/api/local-cli/status?refresh=1" : "/api/local-cli/status",
    );
    return normalizeSnapshot(data);
  },
  select: async (input: { cli?: LocalCliId; executionMode?: LocalCliExecutionMode }): Promise<LocalCliStatusSnapshot> => {
    const data = await requestLocalCli<LocalCliStatusSnapshot>("POST", "/api/local-cli/select", input);
    return normalizeSnapshot(data);
  },
  openLogin: async (cli: LocalCliId): Promise<{ ok: boolean; detail?: string; message?: string }> => {
    const res = await requestLocalCli<{ ok: boolean; detail?: string; message?: string }>(
      "POST",
      "/api/local-cli/open-login",
      { cli },
    );
    return { ...res, detail: res.detail || res.message };
  },
};

export function isCliNeedsLoginError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const err = cause as { code?: unknown; message?: unknown };
  if (err.code === "CLI_NEEDS_LOGIN") return true;
  if (typeof err.message === "string" && /CLI_NEEDS_LOGIN|尚未登录|登录已失效|认证失效|not logged in/i.test(err.message)) {
    return true;
  }
  return false;
}

interface LocalCliStoreState {
  snapshot: LocalCliStatusSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string;
}

let storeState: LocalCliStoreState = {
  snapshot: null,
  loading: false,
  refreshing: false,
  error: "",
};
const listeners = new Set<() => void>();
let inflightRequest: Promise<LocalCliStatusSnapshot | null> | null = null;
let lastFocusRefreshAt = 0;
let focusListenerInstalled = false;

function emitStore() {
  for (const listener of listeners) listener();
}

function setStore(patch: Partial<LocalCliStoreState>) {
  storeState = { ...storeState, ...patch };
  emitStore();
}

export function resetLocalCliStoreForTests() {
  storeState = { snapshot: null, loading: false, refreshing: false, error: "" };
  inflightRequest = null;
  lastFocusRefreshAt = 0;
  emitStore();
}

export async function refreshLocalCliStatus(forceRefresh = false): Promise<LocalCliStatusSnapshot | null> {
  if (inflightRequest && !forceRefresh) return inflightRequest;
  setStore({
    loading: !storeState.snapshot,
    refreshing: Boolean(storeState.snapshot) || forceRefresh,
    error: "",
  });
  const promise = localCliApi
    .status(forceRefresh)
    .then(snapshot => {
      setStore({ snapshot, loading: false, refreshing: false, error: "" });
      return snapshot;
    })
    .catch(cause => {
      setStore({
        loading: false,
        refreshing: false,
        error: cause instanceof Error ? cause.message : "读取本机 CLI 状态失败",
      });
      return null;
    })
    .finally(() => {
      if (inflightRequest === promise) inflightRequest = null;
    });
  inflightRequest = promise;
  return promise;
}

export async function selectLocalCli(input: { cli?: LocalCliId; executionMode?: LocalCliExecutionMode }): Promise<LocalCliStatusSnapshot | null> {
  setStore({ refreshing: true, error: "" });
  try {
    const snapshot = await localCliApi.select(input);
    setStore({ snapshot, loading: false, refreshing: false, error: "" });
    return snapshot;
  } catch (cause) {
    setStore({
      refreshing: false,
      error: cause instanceof Error ? cause.message : "切换本机 CLI 设置失败",
    });
    return null;
  }
}

export function markActiveCliNeedsLogin(targetCli?: LocalCliId, detail?: string) {
  const current = storeState.snapshot;
  if (!current) {
    const cli: LocalCliId = targetCli ?? "codex";
    setStore({
      snapshot: {
        ok: true,
        activeCli: cli,
        executionMode: "auto",
        clients: [
          {
            id: cli,
            label: cli === "agy" ? "AGY" : cli === "grok" ? "Grok" : "Codex",
            status: "needs_login",
            loginCommand: DEFAULT_LOGIN_COMMANDS[cli],
            detail: detail || "登录状态已失效，请重新登录。",
          },
        ],
      },
    });
    return;
  }
  const cli = targetCli ?? current.activeCli ?? "codex";
  const nextClients = current.clients.map(item =>
    item.id === cli
      ? { ...item, status: "needs_login" as const, detail: detail || item.detail || "登录状态已失效，请重新登录。" }
      : item,
  );
  setStore({
    snapshot: { ...current, activeCli: cli, clients: nextClients },
  });
}

function ensureFocusAutoRefresh() {
  if (focusListenerInstalled || typeof window === "undefined") return;
  focusListenerInstalled = true;
  window.addEventListener("focus", () => {
    const snap = storeState.snapshot;
    if (!snap) return;
    const hasNeedsLogin = snap.clients.some(item => item.status === "needs_login" || item.status === "probe_timeout");
    if (!hasNeedsLogin) return;
    const now = Date.now();
    if (now - lastFocusRefreshAt < 5000) return;
    lastFocusRefreshAt = now;
    void refreshLocalCliStatus(true);
  });
}

export function useLocalCliStatus(enabled = true) {
  const state = useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => storeState,
  );

  useEffect(() => {
    if (!enabled) return;
    ensureFocusAutoRefresh();
    if (!storeState.snapshot && !inflightRequest) {
      void refreshLocalCliStatus(false);
    }
  }, [enabled]);

  const activeClient = state.snapshot?.activeCli
    ? state.snapshot.clients.find(item => item.id === state.snapshot?.activeCli) ?? null
    : null;
  const allNotInstalled =
    Boolean(state.snapshot && state.snapshot.clients.length > 0) &&
    state.snapshot!.clients.every(item => item.status === "not_installed");

  return {
    snapshot: state.snapshot,
    activeClient,
    allNotInstalled,
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    refresh: (force = true) => refreshLocalCliStatus(force),
    select: selectLocalCli,
    openLogin: (cli: LocalCliId) => localCliApi.openLogin(cli),
    markNeedsLogin: markActiveCliNeedsLogin,
  };
}
