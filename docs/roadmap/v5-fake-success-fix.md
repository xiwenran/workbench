# V5 出图「假成功」根治

> 关闭于 2026-07-12，commit `66c9596`。本文件记录根因与坑，不写状态。

## 现象

用户在内容做图页点「开始生成」，弹出黑色 toast「图片生成成功」，但画布空白、项目文件夹里没有任何产物。

## 根因链（三层叠加）

1. `packages/core/src/task-engine.ts` 的 `enqueue()` **有意吞掉任务异常**——它把失败写进 `record.status="failed"` 和 `record.error`，供任务列表展示，从不 rethrow。这是设计意图，不是 bug。
2. `workbench-service.ts` 的 `runCatalogVisualSkill()`（内容做图卡片实际走的路径）**没有检查任务是否失败**，直接 `return { imagePaths: result?.imagePaths ?? [] }` —— 任务失败时 `result` 是 `undefined`，于是返回空数组，HTTP 仍然是 200。
3. 前端 `ContentCreationModule` 只要 `await` 没抛异常就无条件弹「生成成功」。

三层合起来 = 失败被一路包装成成功。同一个 service 里的 `translateProject` 早在 P3 就补过 `if (!result) throw new Error(task.error ?? ...)`，`runCatalogVisualSkill` 是漏做这一步的那个。

## 复现证据

修复前：
```
POST /api/projects/:id/visual-catalog → HTTP 200
{"imagePaths":[],"promptFilePaths":[],"task":{"status":"failed","error":"ENOENT: ... normalized.md"}}
```
真实错误就藏在响应里没人看。修复后同样的坏请求：
```
→ HTTP 500  {"error":"[visual-skill-runner] baoyu-xhs-images: Missing required dimension: layout"}
```

## 修法

- `runCatalogVisualSkill` 与 `runVendoredSkill`（同款漏洞，一并补）在 `result` 为空时 `throw new Error(task.error ?? ...)`。
- `server/src/index.ts` 新增 `app.onError`，把任意路由抛出的真实 Error message 包成 `{error: message}` JSON 返回。

## 踩坑：Hono 的 onError 必须挂顶层实例

`api.route()` 是把子路由的路由表**合并进父实例**，dispatch 走的是父实例。因此 `onError` 挂在子路由实例上不会触发，必须挂在顶层 `app` 上（已实测确认）。不修这一层，前端拿到的仍是无信息的纯文本 "Internal Server Error"。

## 未覆盖的部分（诚实边界）

成功路径（真实出图跑通）当时未验证——本机 `~/.config/content-workbench/state/settings.json` 里 `imageProviders` 是空配置（endpoint/apiKey 均为空串），没有真实 key 可用。这也顺带解释了用户那次失败的直接原因：**key 很可能填了没点「保存设置」**。成功路径归入 V5-P2-2 的用户自测。
