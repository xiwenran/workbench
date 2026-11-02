export const BROWSER_AUTOMATION_VERSION = '0.0.84';
export const BROWSER_EXTENSION_URL = 'https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm';
export const BROWSER_AUTOMATION_TOOLS = ['snapshot', 'navigate', 'click', 'type', 'select_option', 'press_key', 'tabs', 'wait_for', 'screenshot', 'upload', 'console'] as const;
export type BrowserAutomationTool = typeof BROWSER_AUTOMATION_TOOLS[number];
export interface BrowserAutomationConfig { enabled: boolean; profileDirectory?: string }
export interface BrowserAutomationStatus {
  available: boolean;
  enabled: boolean;
  state: 'unavailable' | 'off' | 'waiting_page' | 'connecting' | 'connected' | 'running' | 'paused' | 'error';
  version: string;
  profileDirectory?: string;
  occupied: boolean;
  message: string;
}
export type BrowserAutomationControl = 'connect' | 'pause' | 'resume' | 'disconnect';
export interface BrowserAutomationOwner { threadId: string; cwd: string }
export type BrowserAutomationContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export interface BrowserAutomationResult { content: BrowserAutomationContent[]; isError?: boolean }
