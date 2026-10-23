const paths = {
  video: <><rect x="3" y="5" width="13" height="14" rx="3"/><path d="m16 10 5-3v10l-5-3M8 9l4 3-4 3Z"/></>,
  phone: <><rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10 5h4M11 19h2"/></>,
  products: <><path d="M5 7h14l1 14H4L5 7Z"/><path d="M8 8V6a4 4 0 0 1 8 0v2"/></>,
  research: <><path d="M4 3h12v7M4 3v18h7M7 7h6M7 11h3"/><circle cx="16" cy="16" r="4"/><path d="m19 19 3 3"/></>,
  conversation: <><path d="M4 4h16v14H10l-6 3V4Z"/><path d="M8 9h8M8 13h5"/></>,
  skills: <path d="M4 4h6a3 3 0 1 1 6 0h4v6a3 3 0 1 0 0 6v4h-6a3 3 0 1 0-6 0H4v-6a3 3 0 1 1 0-6Z"/>,
  knowledge: <><path d="M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Z"/><path d="M12 5v15"/></>,
  visual: <><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 4-6 5 7"/></>,
  text: <><path d="m5 15 12-12 4 4L9 19l-6 2Z"/><path d="m14 6 4 4"/></>,
  history: <><path d="M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2"/></>,
  settings: <><circle cx="12" cy="12" r="4"/><path d="m9 3-.7 3L5 7l-2 3 2 2-.2 3 3 2 1 4h5l1-3 3-1 3-3-2-2 .2-3-3-2-1-4Z"/></>
};
export function ModuleIcon({ kind }: { kind: keyof typeof paths }) {
  return <span className={`module-icon module-icon--${kind}`} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[kind]}</svg></span>;
}
