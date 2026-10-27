# 浏览器发布首版

先通过 Codex 桌面端调用，稳定后接入工作台「发布」部分。平台与发布渠道分别保存：小红书、X 是平台，比特浏览器、蚁小二是渠道。知发已有的素材、排期和发布记录能力后续纳入同一部分。

当前已实现小红书图文的任务核心、比特接口、填写预览、确认提交、统一发布账本、账号异常暂停和作品详情核验。只完成离线验证，尚未在真实账号上验证。X、蚁小二执行、视频、定时发布及工作台界面暂未接入。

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

`profiles` 不打开窗口。`account` 会打开指定环境，并临时新建只读账号核对页，完成后只关闭该临时页，不关闭浏览器。发生登录或验证异常时保留页面，供人工处理。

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
  "images": ["/absolute/path/cover.png", "/absolute/path/page-1.png"],
  "review": {
    "rightsConfirmed": true,
    "factsConfirmed": true,
    "platformRulesConfirmed": true,
    "aiGenerated": false,
    "commercial": false
  }
}
```

任务编号在同一记录目录内唯一。图片使用绝对路径，正文原样填写，不自动改写。首版采用保守的标题与正文长度限制，平台仍可能有额外校验。正文中的 `#文字` 作为普通正文输入，尚未实现话题联想选择，不能据此宣称已添加可点击话题。

`review` 由内容负责人根据实际材料明确确认，Codex 不得自行把未知授权、未核实事实或平台适用性填成已确认。AI 参与和商业推广须如实填写，声明为 AI 内容时正文应有清晰说明，商业内容应说明商业性质。上述声明和正文检查不代替平台自身标识要求、图片审阅、版权核对或最终审核。

填写、预览与提交分开：

```bash
node --import tsx scripts/browser-publish.ts validate --task TASK.json
node --import tsx scripts/browser-publish.ts prepare --task TASK.json --state .tmp/browser-publishing
node --import tsx scripts/browser-publish.ts show --id note-20261027-001 --state .tmp/browser-publishing
```

`validate` 返回 `valid-local-input`、各图片字节数、摘要及 `reviewReport`。该状态只说明本地输入可读取，不代表已通过合规检查。报告中的 `issues` 会阻止准备，`warnings` 提醒人工复核。素材缺失或读取失败时返回非零退出码，不创建发布记录。读取采用文件流，不将整批图片同时载入内存。

`prepare` 先完成明确声明与文字检查、登记统一账本、核对小红书主页及创作者页面的实际账号，再逐张上传素材、填写独立发布页，等待检查，不点击发布。读取不到创作者账号编号时停止，不用期望账号代替观测结果。图片可能已经传到平台，即使尚未公开，也不能把这一步称为离线预演。浏览器页面和本地记录均保留，首版不自动承诺平台草稿已保存。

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
| `published` | 本次创建响应的编号与公开详情一致，且作者、文字、图片字节及顺序全部匹配 |

按钮点击、页面跳转或退出码成功不等于公开发布成功。点击期间只读观察该页面的新建请求及响应，仅将匹配本任务文字、且不是编辑已有作品的创建响应保存为本次回执；随后核对页面链接及公开详情。未知接口、响应格式或缺失回执均保留 `unknown`，不从历史作品补报成功，也不自动重试。进程在回执落盘前退出同样保留未知。核验不能替代后续平台审核结果或持续可见性的判断。

同一平台账号的发布任务串行执行，关联哪个浏览器环境都不改变这一点。前后两次预览顺序读取实际图片字节，与本地素材摘要逐张比较。公开详情还需核对图片字节；平台压缩、转码或跨域限制导致无法比对时，填写阶段停止或提交后保持未知。当前没有放宽图片核对的开关，这一路径的实际兼容性需要现场验证。

验证码、账号受限、登录失效、身份不符和可见内容拒绝会停止操作，并暂停该账号的新任务。没有自动切换环境、绕过验证或换渠道重试的动作。页面结构变化或结果不明也需要人工核对。

账号恢复只处理本地占用及暂停状态：

```bash
node --import tsx scripts/browser-publish.ts account-status --platform xiaohongshu --account XHS_USER_ID
node --import tsx scripts/browser-publish.ts recover-account --platform xiaohongshu --account XHS_USER_ID
node --import tsx scripts/browser-publish.ts acknowledge-stop --platform xiaohongshu --account XHS_USER_ID --confirm STATUS_DIGEST --reason "已核对账号及原任务"
```

`recover-account` 只回收已退出进程的占用，未决任务转为未知并暂停账号，不触发发布。原进程仍在或标记损坏时停止。人工核对后的 `acknowledge-stop` 需要匹配当前账号状态摘要，只解除账号暂停，保留原任务的未知或成功事实，也不允许相同内容重新登记。

统一账本的内容指纹由平台账号、标题、正文和图片字节摘要组成，忽略任务编号、记录目录、浏览器环境、发布渠道、空白差异和图片调序。相同内容一旦登记，换这些参数也不能重发。它不判断语义近似、洗稿、重新编码后的相同图片或图中违规内容。

本地记录含待发布正文、素材路径和账号编号，保存在 `--state` 指定目录。首版示例使用被 Git 忽略的 `.tmp/browser-publishing`，这些文件属于恢复证据，应保留到任务结束并完成核对，不能按一般缓存清理。统一账本固定在当前用户主目录下的 `.local/share/content-workbench/publishing`，不同源码副本及 `--state` 均复用同一位置；工作台接入时也须复用。删掉账本、换操作系统用户、从其他电脑或独立旧客户端发布，不在当前防重复覆盖范围内。

旧版没有统一账本归属的准备记录保留可读，但不允许直接提交，需先人工核对。当前 Windows 真实文件持久化及浏览器运行未验证，不作为已交付平台能力。

## 工作台接入

业务入口为 `BrowserPublishingService`，通过 `PublishingAdapter` 调用渠道实现。任务对象同时保存 `platform` 与 `channel`，后续工作台服务直接调用同一业务核心，界面负责素材选择、确认和结果展示。

X 和蚁小二保留明确的类型位置，未接入的组合直接报错。账本的账号和内容归属不包含渠道，后续渠道接入同一账本后才受统一防重复保护；独立运行的旧知发客户端目前并未自动接入这份账本。后续复用知发内容与排期能力时，不恢复旧比特发布脚本，也不把知发作为第三个渠道。

## 选型与验证依据

「1＋2」路线保留。第一个项目用于小红书命令、比特连接和分步发布的适配参考，第二个用于账号与环境绑定、浏览器与平台任务分离的参考；各部分对应代码和舍弃原因记录在 [固定来源清单](browser-publishing-sources.json)。没有整体安装旧项目或宣称完成它们的上游集成。

截至 2026-10-27，GitHub 提交记录显示 `leafmelody/xhs-skills` 最近更新为 2026-04-02，`gaohongxiang/twitter_script` 为 2023-03-15。旧项目的固定凭据、指纹／代理修改、关闭其他窗口、点击后直接报成功及自动重复提交均没有沿用。

页面结构另对照 `xpzouying/xiaohongshu-mcp` 的公开源码及 2026-09-22 发布修复，采用创作者会话准备、逐张上传及预览等待，并按具体作品编号核对公开详情。新实现使用标准浏览器鼠标、文字输入与文件上传，不复用知发旧实现，也不派发网页内部发布事件。上述方式不能保证不被平台识别，真实稳定性留待本人安排现场验证。

- [比特浏览器官方本地接口](https://doc.bitbrowser.cn/api-jie-kou-wen-dang/liu-lan-qi-jie-kou)
- [浏览器连接参考项目维护记录](https://github.com/leafmelody/xhs-skills/commits/main/)
- [X 参考项目维护记录](https://github.com/gaohongxiang/twitter_script/commits/main/)
- [较新发布修复](https://github.com/xpzouying/xiaohongshu-mcp/commit/8eae4eb22ca1135e53f3e2da6c449fdfe5b492ff)
- [创建请求结构参考](https://github.com/ReaJason/xhs/blob/f4b62d9f8e4078e631fc6e4ec8e430bc711ee9f0/xhs/core.py)：该文件最近相关提交为 2025-07-01，仅据此识别普通点击已产生的新建请求，不调用其签名或私有发布接口。响应解析为保守候选格式，尚未取得真实站点抓包证据；不能解析时保留未知。

离线检查覆盖任务持久化、确认摘要、账号错配、素材变化、并发提交、提交结果未知、窗口列表脱敏和标准浏览器输入，另包含命令行真实进程的本地预检、同域导航等待与模拟连接的乱序响应和断线。运行：

```bash
node --import tsx --test packages/core/src/browser-publishing.test.ts
node --import tsx --test packages/core/src/publishing-ledger.test.ts packages/core/src/publishing-safety.test.ts
```

按本轮要求，不打开真实账号、不填写或提交测试笔记，不以离线检查宣称现场发布可用。
