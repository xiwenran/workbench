import { useCallback, useEffect, useState } from "react";
import type { CodexAccountStatus } from "@core/codex-account-types.js";
import { codexAccountApi } from "./codex-account-api.js";

export function useCodexAccount(managed: boolean) {
  const [status, setStatus] = useState<CodexAccountStatus | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const refresh = useCallback(async () => {
    try { setStatus(await codexAccountApi.status()); setDisconnected(false); }
    catch { setDisconnected(true); }
  }, []);
  useEffect(() => {
    if (!managed) return;
    void refresh();
    return codexAccountApi.subscribe((next) => { setStatus(next); setDisconnected(false); }, () => setDisconnected(true));
  }, [managed, refresh]);
  return { status, disconnected, refresh };
}
