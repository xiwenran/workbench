import type { WechatInbound } from "./wechat-conversation-bridge.js";

export type WechatWorkerCommand = "status" | "login" | "loginPoll" | "connect" | "disconnect" | "sendText" | "sendImage" | "sendFile" | "sendImageData";
export interface WechatWorkerRequest { id: number; command: WechatWorkerCommand; text?: string; path?: string; imageBase64?: string; contentType?: string }
export type WechatWorkerMessage =
  | { id: number; ok: true; value: { loggedIn?: boolean; senderId?: string; qrImage?: string; loginStatus?: string } }
  | { id: number; ok: false; error: string }
  | { event: "inbound"; value: WechatInbound }
  | { event: "online" }
  | { event: "offline"; error: string }
  | { event: "error"; error: string };

export interface WechatStatus {
  available: boolean;
  loggedIn: boolean;
  connected: boolean;
  connecting?: boolean;
  threadId: string | null;
  busy: boolean;
  queued: number;
  awaitingApproval: boolean;
  qrImage?: string;
  loginStatus?: string;
  error?: string;
}
