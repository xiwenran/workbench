import { useEffect, useState } from "react";
import type { LarkDocumentMessage as Message } from "@core/lark-document-types.js";
import { larkApi } from "../lib/lark-api.js";

export function LarkDocumentMessage({value,threadId}:{value:Message;threadId:string}) {
  const [message,setMessage]=useState(value), [busy,setBusy]=useState(false), [error,setError]=useState("");
  useEffect(()=>setMessage(value),[value]);
  const request=message.request,source=message.source;
  const states={preview:"等待确认",inflight:"已开始，等待核对",unknown:"结果未核实",verified:"已读回核对",readback_matched:"读回正文相符",superseded:"原预览已失效"};
  async function respond(action:"confirm"|"readback") {
    if (!request || busy) return;
    setBusy(true);setError("");
    try {setMessage(await larkApi.respondDocument(threadId,request.id,action));}
    catch(cause){setError(cause instanceof Error?cause.message:String(cause));}
    finally{setBusy(false);}
  }
  return <section className="conversation__notice" aria-label="飞书资料与操作">
    <p>{message.message}</p>
    {source && <><p>{source.title || "飞书文档"} · 取得于 {source.retrievedAt}</p><a href={source.finalUrl} target="_blank" rel="noreferrer">查看云端原文</a><p>正文 SHA-256：{source.sha256}</p><p>缺失信息：{source.missingFields.join("、")}。正文仅作参考。</p><details><summary>完整资料正文</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{source.body}</pre></details></>}
    {request && <>
      <p>账号：{request.accountId} · {request.operation === "create" ? "新建云文档" : "追加到云文档"} · 状态：{states[request.state]}</p>
      <p>目标：<a href={request.targetUrl} target="_blank" rel="noreferrer">{request.targetUrl}</a></p>
      <p>文稿：{request.sourcePath} · 正文 SHA-256：{request.sourceSha256}</p>
      <details open={request.state === "preview"}><summary>本次操作完整预览</summary><p>标题：{request.title}</p>{request.before && <p>追加前云端正文 SHA-256：{request.before.sha256}</p>}<pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{request.markdown}</pre></details>
      {request.state === "preview" ? <button className="primary-button" disabled={busy} onClick={()=>void respond("confirm")}>{busy?"正在处理…":request.operation === "create" ? "允许这次新建" : "允许这次追加"}</button> : request.state === "superseded" ? null : <button className="ghost-button" disabled={busy} onClick={()=>void respond("readback")}>核对云端结果</button>}
      {request.resultUrl && <a href={request.resultUrl} target="_blank" rel="noreferrer">查看结果文档</a>}
      {request.readback && <details><summary>云端读回正文</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{request.readback.body}</pre></details>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
