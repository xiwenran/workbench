import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { LOCAL_CLI_STATUS_LABEL, useLocalCliStatus } from "../lib/local-cli-api.js";

const DEFAULT_WIDTH = 380;
const MIN_WIDTH = 300;
const MAX_WIDTH = 560;

function readSavedWidth(key?: string): number {
  if (!key) return DEFAULT_WIDTH;
  try {
    const raw = window.localStorage?.getItem(key);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, parsed)) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveWidth(key: string | undefined, value: number) {
  if (!key) return;
  try {
    window.localStorage?.setItem(key, String(Math.round(value)));
  } catch {
    /* 存储不可用时仅在本次运行保持宽度 */
  }
}

export function ModuleAiDrawerTrigger({
  open,
  onToggle,
  controls,
  label = "AI 助手",
}: {
  open: boolean;
  onToggle: () => void;
  controls?: string;
  label?: string;
}) {
  return (
    <button
      type="button"
      className="ai-drawer-trigger"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      title={`${open ? "收起" : "展开"}${label} (⌘J)`}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.5l-3 2.2V11.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
      </svg>
      <span>{label}</span>
      <span className="ai-drawer-trigger__kbd" aria-hidden="true">⌘J</span>
    </button>
  );
}

export function ModuleAiDrawer({
  open,
  onClose,
  onToggle,
  active = true,
  title = "AI 助手",
  drawerId,
  drawerLabel = "AI 助手会话",
  widthKey,
  assistant,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onToggle?: () => void;
  active?: boolean;
  title?: string;
  drawerId?: string;
  drawerLabel?: string;
  widthKey?: string;
  assistant: ReactNode;
  children: ReactNode;
}) {
  const generatedId = useId();
  const id = drawerId ?? generatedId;
  const localCli = useLocalCliStatus(open);
  const [width, setWidth] = useState(() => readSavedWidth(widthKey));
  const [dragging, setDragging] = useState(false);
  const startRef = useRef<{ x: number; width: number } | null>(null);

  // ⌘J / Ctrl+J 快捷键切换当前活动模块的右侧 AI 助手分栏
  useEffect(() => {
    if (!active || !onToggle) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        onToggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, onToggle]);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: MouseEvent) => {
      const origin = startRef.current;
      if (!origin) return;
      const next = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, origin.width + (origin.x - event.clientX)));
      setWidth(next);
    };
    const onUp = () => {
      setDragging(false);
      setWidth(current => {
        saveWidth(widthKey, current);
        return current;
      });
      startRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging, widthKey]);

  const drawerStyle = { "--ai-drawer-width": `${width}px` } as CSSProperties;
  const activeClient = localCli.activeClient;
  const activeDotTone = activeClient?.status === "ready"
    ? "is-ready"
    : activeClient?.status === "needs_login" || activeClient?.status === "probe_timeout"
      ? "is-needs-login"
      : "is-missing";

  return (
    <div className="ai-drawer-shell">
      <div className="ai-drawer-shell__content">{children}</div>
      <div className="ai-drawer__backdrop" data-open={open ? "true" : "false"} onClick={onClose} aria-hidden="true" />
      <aside
        id={id}
        className="ai-drawer"
        data-open={open ? "true" : "false"}
        style={drawerStyle}
        aria-label={drawerLabel}
        aria-hidden={!open}
      >
        <div
          className={`ai-drawer__resize${dragging ? " is-dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整 AI 助手栏宽度"
          onMouseDown={(event) => {
            event.preventDefault();
            startRef.current = { x: event.clientX, width };
            setDragging(true);
          }}
        />
        <header className="ai-drawer__header">
          <div className="ai-drawer__header-main">
            <h3 className="ai-drawer__title">{title}</h3>
            {activeClient && (
              <span
                className="ai-drawer__cli-status"
                title={`${activeClient.label} · ${LOCAL_CLI_STATUS_LABEL[activeClient.status]}`}
              >
                <span className={`local-cli-dot ${activeDotTone}`} aria-hidden="true" />
              </span>
            )}
          </div>
          <button type="button" className="ai-drawer__close" aria-label="收起 AI 助手" onClick={onClose}>×</button>
        </header>
        <div className="ai-drawer__body">{assistant}</div>
      </aside>
    </div>
  );
}
