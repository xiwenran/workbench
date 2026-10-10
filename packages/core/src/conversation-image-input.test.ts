import test from "node:test";
import assert from "node:assert/strict";
import { conversationImageBytes, conversationImageTarget } from "./conversation-image-input.js";
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6AAAAAElFTkSuQmCC";
test("草图和快照保存只接 PNG，限制尺寸及受保护保存位置", () => {
  assert.equal(conversationImageBytes(png).subarray(0, 4).toString("hex"), "89504e47");
  assert.throws(() => conversationImageBytes("data:image/jpeg;base64,AAA="));
  assert.throws(() => conversationImageBytes("data:image/png;base64,AAA="));
  const large = conversationImageBytes(png); large.writeUInt32BE(5000, 16);
  assert.throws(() => conversationImageBytes(`data:image/png;base64,${large.toString("base64")}`), /尺寸/);
  assert.equal(conversationImageTarget("/work/草图.png"), "/work/草图.png");
  for (const target of ["relative.png", "/work/image.js", "/work/.ssh/preview.png", "/work/.git/preview.png"]) assert.throws(() => conversationImageTarget(target));
});
