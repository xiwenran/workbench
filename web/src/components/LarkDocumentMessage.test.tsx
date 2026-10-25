import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {LarkDocumentMessage} from "./LarkDocumentMessage.js";
test("飞书预览在会话完整展示账号、目标与正文，内部编号不要求用户输入",()=>{
  const html=renderToStaticMarkup(<LarkDocumentMessage threadId="thread" value={{kind:"preview",message:"阅读完整预览后确认",request:{id:"internal-request",fingerprint:"fingerprint",threadId:"thread",cwd:"/fixture",accountId:"account-fixture",operation:"append",targetUrl:"https://fixture.feishu.cn/docx/target",sourcePath:"/fixture/稿件.md",sourceSha256:"body-sha",title:"稿件",markdown:"<script>正文</script>\nEND_OF_BODY",createdAt:"fixture",state:"preview"}}}/>);
  assert.ok(html.includes("account-fixture"));assert.ok(html.includes("https://fixture.feishu.cn/docx/target"));assert.ok(html.includes("END_OF_BODY"));assert.ok(html.includes("允许这次追加"));assert.ok(!html.includes("internal-request"));assert.ok(html.includes("&lt;script&gt;"));
});
