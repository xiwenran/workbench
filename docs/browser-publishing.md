# 浏览器发布首版

先通过 Codex 桌面端调用，稳定后接入工作台「发布」部分。平台与发布渠道分别保存：小红书、X 是平台，比特浏览器、蚁小二是渠道。知发已有的素材、排期和发布记录能力后续纳入同一部分。

当前已实现小红书图文的任务核心、比特接口、填写预览、确认提交和保守核验。只完成离线验证，尚未在真实账号上验证。X、蚁小二执行、视频、定时发布及工作台界面暂未接入。

## 使用条件

- 当前仓库已安装的 Node.js 22 或更高版本及 `tsx`，无需新增 Python 或自动化浏览器包。
- 比特浏览器已登录并启用本地接口，指定环境已登录小红书。
- 明确的比特环境编号和小红书用户编号，二者分别核对。
- 本地 PNG、JPEG 或 WebP 图片，按任务中的数组顺序上传。

所有浏览器命令均为按需执行。首版不会扫描个人客户端配置、导出 Cookie 或保存接口密钥。接口需要鉴权时，由调用环境注入 `BITBROWSER_API_KEY`，不要将密钥写入任务或聊天。

## Codex 调用入口

在仓库根目录运行：

```bash
node --import tsx scripts/browser-publish.ts --help
node --import tsx scripts/browser-publish.ts capabilities
```

以上两条不连接浏览器。命令 `validate` 检查任务字段、本地图片是否可读取及文件大小，按图片顺序生成 SHA-256 和任务摘要，也不连接或上传。它不解码图片，平台格式要求仍需在后续现场验证。

允许现场验证后，先读取环境列表，再对选定环境核对账号：

```bash
node --import tsx scripts/browser-publish.ts profiles
node --import tsx scripts/browser-publish.ts account --profile PROFILE_ID
```

`profiles` 不打开窗口。`account` 会打开指定环境，并临时新建只读账号核对页，完成后只关闭该临时页，不关闭浏览器。

任务为 UTF-8 JSON 文件，字段固定：

```json
{
  "schemaVersion": 1,
  "taskId": "note-20261027-001",
  "platform": "xiaohongshu",
  "channel": "bitbrowser",
  "profileId": "PROFILE_ID",
  "accountId": "XHS_USER_ID",
  "title": "待发布标题",
  "content": "已确认的完整正文",
  "images": ["/absolute/path/cover.png", "/absolute/path/page-1.png"]
}
```

任务编号在同一记录目录内唯一。图片使用绝对路径，正文原样填写，不自动改写。首版采用保守的标题与正文长度限制，平台仍可能有额外校验。正文中的 `#文字` 作为普通正文输入，尚未实现话题联想选择，不能据此宣称已添加可点击话题。

填写、预览与提交分开：

```bash
node --import tsx scripts/browser-publish.ts validate --task TASK.json
node --import tsx scripts/browser-publish.ts prepare --task TASK.json --state .tmp/browser-publishing
node --import tsx scripts/browser-publish.ts show --id note-20261027-001 --state .tmp/browser-publishing
```

`validate` 返回 `valid-local-input`、各图片字节数及摘要。素材缺失或读取失败时返回非零退出码，不创建发布记录。读取采用文件流，不将整批图片同时载入内存。

`prepare` 会实际上传素材、填写独立发布页，等待检查，不点击发布。图片可能已经传到平台，即使尚未公开，也不能把这一步称为离线预演。浏览器页面和本地记录均保留，首版不自动承诺平台草稿已保存。

确认账号、标题、正文、图片顺序和浏览器预览后，使用记录中的 `digest`：

```bash
node --import tsx scripts/browser-publish.ts submit --id note-20261027-001 --confirm DIGEST --state .tmp/browser-publishing
node --import tsx scripts/browser-publish.ts verify --id note-20261027-001 --state .tmp/browser-publishing
```

确认摘要用于绑定本次内容及图片字节，不能代替人工授权。Codex 只有在当前任务得到明确发布授权后才调用 `submit`。

## 结果与恢复

| 状态 | 含义与处理 |
|---|---|
| `preparing` | 填写开始但未完成核对。保留原页面，检查原因，不自动重新上传 |
| `prepared` | 已完成填写及读回，等待最终确认 |
| `submitting` | 已登记即将提交。若进程退出，重新运行 `verify`，不重发 |
| `unknown` | 没有足够的发布证据，只核验原任务或人工检查创作者中心 |
| `published` | 在本任务页读到成功提示及唯一作品链接，且账号一致 |

按钮点击、页面跳转或退出码成功不等于公开发布成功。首版取得不到唯一作品链接时会保留 `unknown`，不自动重试。核验不能替代平台审核通过的判断。

同一比特环境的发布任务串行执行。进程异常退出可能保留临时占用标记，须先确认原进程与任务状态，再处理标记。未知任务不能通过更换任务编号来重发。

本地记录含待发布正文、素材路径和账号编号，保存在 `--state` 指定目录。首版示例使用被 Git 忽略的 `.tmp/browser-publishing`，这些文件属于恢复证据，应保留到任务结束并完成核对，不能按一般缓存清理。

## 工作台接入

业务入口为 `BrowserPublishingService`，通过 `PublishingAdapter` 调用渠道实现。任务对象同时保存 `platform` 与 `channel`，后续工作台服务直接调用同一业务核心，界面负责素材选择、确认和结果展示。

X 和蚁小二保留明确的类型位置，未接入的组合直接报错。后续接入知发时复用内容与排期能力，不自动恢复旧比特发布脚本，也不把知发作为第三个渠道。

## 选型与验证依据

截至 2026-10-27，GitHub 提交记录显示 `leafmelody/xhs-skills` 最近更新为 2026-04-02，`gaohongxiang/twitter_script` 为 2023-03-15。二者只用于方案比较，没有安装、复制其发布模块。

页面结构参考 `xpzouying/xiaohongshu-mcp` 的公开源码及 2026-09-22 发布修复。新实现使用标准浏览器鼠标、文字输入与文件上传，不复用知发旧实现，也不派发网页内部发布事件。上述方式不能保证不被平台识别，真实稳定性留待本人安排现场验证。

- [比特浏览器官方本地接口](https://doc.bitbrowser.cn/api-jie-kou-wen-dang/liu-lan-qi-jie-kou)
- [浏览器连接参考项目维护记录](https://github.com/leafmelody/xhs-skills/commits/main/)
- [X 参考项目维护记录](https://github.com/gaohongxiang/twitter_script/commits/main/)
- [较新发布修复](https://github.com/xpzouying/xiaohongshu-mcp/commit/8eae4eb22ca1135e53f3e2da6c449fdfe5b492ff)

离线检查覆盖任务持久化、确认摘要、账号错配、素材变化、并发提交、提交结果未知、窗口列表脱敏和标准浏览器输入，另包含命令行真实进程的本地预检、同域导航等待与模拟连接的乱序响应和断线。运行：

```bash
node --import tsx --test packages/core/src/browser-publishing.test.ts
```

按本轮要求，不打开真实账号、不填写或提交测试笔记，不以离线检查宣称现场发布可用。
