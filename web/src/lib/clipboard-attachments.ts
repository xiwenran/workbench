import type { ConversationTurnInput } from "@core/conversation-types.js";
import type { TuyanDesktopBridge } from "./native-bridge.js";

type Attachment = NonNullable<ConversationTurnInput["attachments"]>[number];
type ClipboardBridge = Required<Pick<TuyanDesktopBridge, "clipboardFilePath" | "saveClipboardFile">>;

export const MAX_PASTED_FILE_BYTES = 25 * 1024 * 1024;

export function pastedFiles(data: Pick<DataTransfer, "files" | "items">): File[] {
  const files = Array.from(data.files ?? []);
  if (files.length) return files;
  return Array.from(data.items ?? []).filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter((file): file is File => Boolean(file));
}

export async function pastedAttachment(file: File, bridge: ClipboardBridge): Promise<Attachment> {
  const name = file.name || "粘贴文件";
  let path = bridge.clipboardFilePath(file);
  if (!path) {
    if (!file.size || file.size > MAX_PASTED_FILE_BYTES) throw new Error(`剪贴板文件「${name}」为空或超过 25 MB，请改用「文件和图片」选择本机文件。`);
    path = await bridge.saveClipboardFile(name, file.type, new Uint8Array(await file.arrayBuffer()));
  }
  return { path, name, type: /\.(png|jpe?g|webp|gif)$/i.test(path) ? "localImage" : "mention" };
}
