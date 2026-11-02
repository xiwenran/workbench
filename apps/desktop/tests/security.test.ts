import fs from "node:fs/promises";
import vm from "node:vm";
import { transform } from "esbuild";
import assert from "node:assert/strict";
import test from "node:test";
import { absoluteFilePath, externalUrl, headersForServiceOrigin, isTrustedSender, readyMessage } from "../src/security.js";
import path from "node:path";

test("nonce Cookie 只向服务精确origin发送，同主机其他端口也移除", () => {
  const origin = "http://127.0.0.1:48231";
  const headers = { Cookie: "tuyan_session_48231=secret", Accept: "text/html" };
  assert.deepEqual(headersForServiceOrigin(headers, origin + "/api", origin), headers);
  for (const url of ["http://127.0.0.1:48232/api", "http://localhost:48231", "https://example.com", "invalid"]) assert.deepEqual(headersForServiceOrigin(headers, url, origin), { Accept: "text/html" });
  assert.deepEqual(headersForServiceOrigin({ cookie: "secret" }, origin, undefined), {});
  assert.equal(headers.Cookie, "tuyan_session_48231=secret");
});

test("显示文件仅接受绝对路径，不执行命令", () => {
  const filePath = path.resolve("tests", "file.txt");
  assert.equal(absoluteFilePath(filePath), filePath);
  for (const value of ["", "relative.txt", "/bad\0path", null]) assert.throws(() => absoluteFilePath(value));
});

test("IPC 仅接受当前主窗口、主 frame 与服务同源", () => {
  const mainFrame = {};
  const contents = { mainFrame, getURL: () => "http://127.0.0.1:48231/" };
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, "http://127.0.0.1:48231"), true);
  for (const event of [{ sender: {}, senderFrame: mainFrame }, { sender: contents, senderFrame: {} }]) assert.equal(isTrustedSender(event, contents, "http://127.0.0.1:48231"), false);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, "http://127.0.0.1:48232"), false);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, undefined), false);
});

test("外部链接校验阻断脚本、文件、带认证信息与非字符串", () => {
  assert.equal(externalUrl("https://example.com/a?q=1"), "https://example.com/a?q=1");
  for (const value of ["javascript:alert(1)", "file:///etc/passwd", "https://user:secret@example.com", {}, null]) assert.throws(() => externalUrl(value));
});

test("启动信息只能是带nonce的随机本机服务", () => {
  assert.deepEqual(readyMessage({ type: "ready", origin: "http://127.0.0.1:48231", sessionToken: "test-nonce" }), { origin: "http://127.0.0.1:48231", sessionToken: "test-nonce" });
  for (const origin of ["http://example.com:3722", "https://127.0.0.1:3722", "http://127.0.0.1:3722/x", "http://u:p@127.0.0.1:3722"]) assert.throws(() => readyMessage({ type: "ready", origin, sessionToken: "test" }));
  assert.throws(() => readyMessage({ type: "ready", origin: "http://127.0.0.1:48231", sessionToken: "" }));
});


test("商品安全存储用途通过真实 IPC 请求和宿主分支传递，拒绝未知用途", async () => {
  const fs = await import("node:fs/promises");
  const { transpileModule } = await import("typescript");
  const { runInNewContext } = await import("node:vm");
  const entry = await fs.readFile(new URL("../../../server/src/desktop-entry.ts", import.meta.url), "utf8");
  const requestSource = entry.slice(entry.indexOf("function integrationRequest("), entry.indexOf("function runtimeCredentialsRequest"));
  const posted: Array<Record<string, unknown>> = [];
  const context = { randomUUID: () => "request", vaultRequests: new Map(), parentPort: { postMessage: (value: Record<string, unknown>) => posted.push(value) }, ProviderStorageError: Error, setTimeout: () => 1 };
  runInNewContext(transpileModule(requestSource, {}).outputText, context);
  runInNewContext('integrationRequest("available", undefined, undefined, undefined, "product")', context);
  assert.equal(posted[0]!.purpose, "product");
  assert.match(entry, /available: purpose => integrationRequest\("available", undefined, undefined, undefined, purpose\)/);
  const main = await fs.readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const begin = main.indexOf('const action = Promise.resolve().then<unknown>(() => value.action === "available"');
  assert.ok(begin >= 0);
  const branch = main.slice(begin, main.indexOf("void action.then", begin));
  const calls: unknown[] = [];
  const vault = { available: (purpose?: string) => { calls.push(purpose); return purpose !== "product"; } };
  for (const [purpose, expected] of [["product", false], [undefined, true]] as const) {
    const result = runInNewContext(transpileModule(branch + "action", {}).outputText, { Promise, value: { action: "available", purpose }, integrationVault: vault });
    assert.equal(await result, expected);
  }
  assert.deepEqual(calls, ["product", undefined]);
  const invalid = runInNewContext(transpileModule(branch + "action", {}).outputText, { Promise, value: { action: "available", purpose: "arbitrary" }, integrationVault: vault });
  await assert.rejects(invalid); assert.equal(calls.length, 2);
});

test('真实复制IPC处理函数验证来源和文本边界，不开放剪贴板读取',async()=>{
 const source=await fs.readFile(new URL('../src/main.ts',import.meta.url),'utf8');
 const match=source.match(/ipcMain\.handle\("tuyan:copy-text",[\s\S]*?\n\}\);/);assert.ok(match);
 const handlers=new Map<string,Function>(),mainFrame={},contents={mainFrame,getURL:()=> 'http://127.0.0.1:48231/'},written:string[]=[];
 const code=await transform(match[0],{loader:'ts'});
 vm.runInNewContext(code.code,{ipcMain:{handle:(name:string,handler:Function)=>handlers.set(name,handler)},Buffer,assertSender:(event:any)=>{if(!isTrustedSender(event,contents,'http://127.0.0.1:48231'))throw Error('来源被拒绝');},clipboard:{writeText:async(value:string)=>{if(value==='写入失败')throw Error('系统剪贴板不可用');written.push(value);}}});
 const copy=handlers.get('tuyan:copy-text')!,good={sender:contents,senderFrame:mainFrame};await copy(good,'真实文本');assert.deepEqual(written,['真实文本']);await assert.rejects(async()=>copy(good,'写入失败'),/系统剪贴板不可用/);
 for(const event of [{sender:{},senderFrame:mainFrame},{sender:contents,senderFrame:{}}])await assert.rejects(async()=>copy(event,'拒绝'),/来源/);
 for(const value of [null,{},Buffer.alloc(1),'x'.repeat(4*1024*1024+1)])await assert.rejects(async()=>copy(good,value),/4 MB/);
 await assert.rejects(async()=>copy(good,'文本','额外参数'),/4 MB/);assert.deepEqual(written,['真实文本']);
});
