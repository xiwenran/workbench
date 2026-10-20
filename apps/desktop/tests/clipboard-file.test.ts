import test from "node:test";
import assert from "node:assert/strict";
import { clipboardFileContent } from "../src/clipboard-file.js";

test("剪贴板内容保留文件类型并拒绝受保护名称与超限字节", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6AAAAAElFTkSuQmCC", "base64"));
  assert.equal(clipboardFileContent("截图", "image/png", png).extension, ".png");
  assert.equal(clipboardFileContent("资料.docx", "application/octet-stream", bytes).extension, ".docx");
  assert.equal(clipboardFileContent("照片.tiff", "image/png", png).extension, ".png");
  assert.equal(clipboardFileContent("资料.png", "application/pdf", bytes).extension, ".pdf");
  assert.equal(clipboardFileContent("资料.png", "application/octet-stream", bytes).extension, ".bin");
  assert.throws(() => clipboardFileContent("伪图片.png", "image/png", bytes), /格式不符/);
  for (const name of [".env", ".git", "../文件.pdf", "passwords.key", "my-credentials.txt"]) {
    assert.throws(() => clipboardFileContent(name, "application/pdf", bytes), /文件名/);
  }
  assert.throws(() => clipboardFileContent("空文件.txt", "text/plain", new Uint8Array()), /为空/);
  assert.throws(() => clipboardFileContent("大文件.txt", "text/plain", new Uint8Array(25 * 1024 * 1024 + 1)), /25 MB/);
});
