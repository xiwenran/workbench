const paths = {
  research: <><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M10 18h4M10 5h4"/></>,
  project: <><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></>,
  sidebar: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  echo: <><path d="M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Z"/><path d="M12 5v15"/></>,
  knowledge: <><path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4Z"/><path d="M8 17h11M9 8h6"/></>,
  data: <><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/></>,
  connections: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/></>,
  wechat: <><path d="M4 5h12v9H9l-3 3v-3H4V5Z"/><path d="M16 10h4v8h-2v2l-3-2h-4v-2"/></>,
  workspace: <><path d="m14.7 6.3 3 3-8.4 8.4H6.3v-3l8.4-8.4Z"/><path d="m13 8 3 3M4 20h16"/></>,
  ai: <><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 4v3M9 12v2M15 12v2"/></>,
  presets: <><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></>,
  skills: <path d="M4 4h6a3 3 0 1 1 6 0h4v6a3 3 0 1 0 0 6v4h-6a3 3 0 1 0-6 0H4v-6a3 3 0 1 1 0-6Z"/>,
  rongjing: <><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/></>,
  zhifa: <><path d="m21 3-9 18-2.5-7.5L3 11l18-8Z"/><path d="M21 3 9.5 13.5"/></>,
  computer: <><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
  browser: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/><path d="m10 12 5 3-3 1-1 3-1-7Z"/></>,
  about: <><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></>,
  products: <><path d="M5 7h14l1 14H4L5 7Z"/><path d="M8 8V6a4 4 0 0 1 8 0v2"/></>
};
export type SettingsNavIconKind = keyof typeof paths;
export function SettingsNavIcon({ kind }: { kind: SettingsNavIconKind }) {
  return <span className={`settings-nav-icon settings-nav-icon--${kind}`} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[kind]}</svg></span>;
}
