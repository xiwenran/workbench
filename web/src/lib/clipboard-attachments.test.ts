import test from "node:test";
import assert from "node:assert/strict";
import { pastedAttachment, pastedFiles, MAX_PASTED_FILE_BYTES } from "./clipboard-attachments.js";

test("粘贴本机文件用原路径，内容型文件保存后按图片或普通附件分类", async () => {
  const backed = { name: "参考.pdf", type: "application/pdf", size: 3, arrayBuffer: () => assert.fail("本机文件不应复制内容") } as unknown as File;
  const content = { name: "截图", type: "image/png", size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as File;
  const saved: Array<{ name: string; mime: string; bytes: number[] }> = [];
  const bridge = {
    clipboardFilePath: (file: File) => file === backed ? "/work/参考.pdf" : "",
    saveClipboardFile: async (name: string, mime: string, bytes: Uint8Array) => { saved.push({ name, mime, bytes: [...bytes] }); return "/app/clipboard/image.png"; },
  };
  assert.deepEqual(pastedFiles({ files: [backed, content], items: [] } as unknown as DataTransfer), [backed, content]);
  assert.deepEqual(await pastedAttachment(backed, bridge), { path: "/work/参考.pdf", name: "参考.pdf", type: "mention" });
  assert.deepEqual(await pastedAttachment(content, bridge), { path: "/app/clipboard/image.png", name: "截图", type: "localImage" });
  assert.deepEqual(saved, [{ name: "截图", mime: "image/png", bytes: [1, 2, 3] }]);
  assert.deepEqual(pastedFiles({ files: [], items: [{ kind: "file", getAsFile: () => content }] } as unknown as DataTransfer), [content]);
});

test("内容型剪贴板文件超限时不读取或保存", async () => {
  const file = { name: "大文件.zip", type: "application/zip", size: MAX_PASTED_FILE_BYTES + 1, arrayBuffer: () => assert.fail("超限不得读取") } as unknown as File;
  const bridge = { clipboardFilePath: () => "", saveClipboardFile: () => assert.fail("超限不得保存") };
  await assert.rejects(pastedAttachment(file, bridge), /25 MB/);
});
