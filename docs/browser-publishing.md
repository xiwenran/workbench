# 小红书统一发布

工作台「设置 → 发布账号」管理账号与比特连接，「发布排期 → 发布管理」通过 AI 对话整理任务，查看图片预览、排期和结果。比特浏览器、蚁小二为可选渠道，使用同一发布账本；平台账号与渠道连接编号分别保存。Codex 命令入口继续保留。

账号和任务管理、两条渠道的图文准备与提交、定时执行、恢复及界面已接入。比特已在一个指定账号完成 4 图真实上传、标题正文填写及逐张图片字节回验，停在待确认预览；公开提交与持续运行稳定性尚未验收。X 和视频沿原优先级后置。

## 工作台使用

1. 在「设置 → 发布账号」通过 AI 对话整理账号草稿，载入后核对名称、小红书真实账号 ID、渠道及连接编号，再手动保存。比特填写窗口 ID；蚁小二填写内部账号 ID，对应平台真实 ID 来自官方 `platformAuthorId`。核对登录账号需明确确认；身份不符或查询异常会暂停同账号的所有渠道。
2. 比特连接可填写本机接口地址及可选密钥。密钥只保留在本次服务内存中，重启后须重新填写，不写入项目或浏览器存储。蚁小二复用「设置 → 知发」已有安全连接。
3. 在「AI 安排」描述内容、账号和时间，载入 AI 草稿后核对；也可展开手动填写，读取已保存知发草稿或填写标题、正文和项目内图片路径。按北京时间设置排期，逐项核对授权、事实和规则，AI 与商业性质必须主动选择「是」或「否」。AI 草稿不填写这些声明。保存任务只写本地数据。
4. 打开任务，确认「上传并准备」。全部图片预览成功加载后，逐张核对顺序、正文和账号，再确认本次内容与排期的公开发布授权。
5. 可对到期任务明确选择「立即执行」，或确认启动排期执行器。停止会撤回后续执行；已经发出的请求仍需等待并核验。修改排期会撤回旧授权，须重新确认。
6. 结果未知时只核验原任务。仅准备失败、尚未进入提交的原任务，可在人工核对并解除账号暂停后明确选择「重新准备原任务」；它不会解除已提交任务的保护。

工作台需持续运行才能到时执行，关闭后保留任务，但重新打开不会自动启动。错过排期超过 15 分钟时撤回自动执行授权，避免唤醒后集中补发。任务详情可修改尚未开始任务的排期；已经提交、未知或已发布的记录不允许改期或取消事实。

「素材与历史记录」保留知发的草稿、素材导入、飞书记录和历史查询。本机工作台的旧知发独立调度入口拒绝新的发布操作，避免绕过统一账本。现有本地草稿可读入新任务；没有迁移或改写历史飞书数据，历史记录不会自动获得新的公开发布授权。其他独立旧客户端仍须保持停机，它们不受本账本控制。

项目任务保存在 `.publishing/`，运行连接密钥不在其中。项目目录中的这些文件属于待发布内容和恢复证据，应按私有数据保留。项目移动、跨机器恢复和其他系统用户不自动继承发布授权；目录归属变化时会停止，需要重新核对。

编辑时，已识别的普通新手引导使用正常关闭按钮；正文话题联想等输入区外浮层通过切换输入焦点自然收起。关闭按钮须属于已核对的普通提示内容，未知遮挡、协议、登录、验证码或账号受限仍停止，不移除网页遮罩。上传后中断时，可在核对原页面、原任务摘要和素材后只读复核现有预览，避免重复上传；已经提交或结果未知的任务仍不能借此恢复。

比特渠道会将正文中以空白分隔的 `#话题` 逐个从联想列表精确选择，并核对实际话题编号与名称。仅输入黑色普通文字不算绑定成功；缺少精确匹配时保留页面停止，不自动改选近似话题。预览与提交前同时核对话题顺序、名称和编号；手动更换话题后，旧确认不能继续发布。本次现场的 4 个话题均已有平台编号，其中页面现有的「工作复盘表」与原任务「工作复盘」不同，原确认不可沿用。

## AI 辅助填写设置

设置页共用 AI 对话入口，可整理融景的服务地址、模型与缓存偏好，以及知发的团队、表格、时间窗、默认音乐和写作服务等常用字段。建议先展示具体改动，点击「核对并保存所列设置」并确认后才写入；设置已经变化时拒绝旧建议，须重新生成。可忽略不采用的建议，历史仍保留。

密钥、登录授权、发布主机开关、账号验证、上传和发布使用各自的人工确认入口。AI 填写工具只能读取非秘密上下文和生成候选，不提供保存、验证或执行发布的操作。新入口复用工作台真实会话，需要已连接 AI；旧会话未注册新工具时需新建对话。真实 AI 回合及真实平台上传发布仍待现场验收。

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
| `submitting` | 已登记提交，或蚁小二已受理且仍在执行。只核验，不重复提交 |
| `unknown` | 没有足够的发布证据，只核验原任务或人工检查创作者中心 |
| `published` | 本次创建响应的编号与公开详情一致，且作者、文字、图片字节及顺序全部匹配 |

比特渠道的成功按公开作品详情核对；蚁小二渠道的成功表示官方接口确认本次创建任务 `allsuccessful`，不冒充公开网页的独立核验。官方仍在处理时保存为 `submitting`，执行器后续只查询原任务，结束前同账号其他任务等待。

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

`PublishingWorkspaceService` 负责账号、任务、排期及授权，`BrowserPublishingService` 负责两条渠道共用的提交账本；HTTP 路由和界面只调用这两个核心。蚁小二通过官方开放接口上传与创建任务，提交请求不自动重试。X 和视频未接入时直接报错，不恢复旧比特脚本，也不把知发作为第三个渠道。

## 选型与验证依据

「1＋2」路线保留。第一个项目用于小红书命令、比特连接和分步发布的适配参考，第二个用于账号与环境绑定、浏览器与平台任务分离的参考；各部分对应代码和舍弃原因记录在 [固定来源清单](browser-publishing-sources.json)。没有整体安装旧项目或宣称完成它们的上游集成。

截至 2026-10-27，GitHub 提交记录显示 `leafmelody/xhs-skills` 最近更新为 2026-04-02，`gaohongxiang/twitter_script` 为 2023-03-15。旧项目的固定凭据、指纹／代理修改、关闭其他窗口、点击后直接报成功及自动重复提交均没有沿用。

页面结构另对照 `xpzouying/xiaohongshu-mcp` 的公开源码及 2026-09-22 发布修复，采用创作者会话准备、逐张上传及预览等待，并按具体作品编号核对公开详情。新实现使用标准浏览器鼠标、文字输入与文件上传，不复用知发旧实现，也不派发网页内部发布事件。上述方式不能保证不被平台识别，真实稳定性留待本人安排现场验证。

- [比特浏览器官方本地接口](https://doc.bitbrowser.cn/api-jie-kou-wen-dang/liu-lan-qi-jie-kou)
- [浏览器连接参考项目维护记录](https://github.com/leafmelody/xhs-skills/commits/main/)
- [X 参考项目维护记录](https://github.com/gaohongxiang/twitter_script/commits/main/)
- [较新发布修复](https://github.com/xpzouying/xiaohongshu-mcp/commit/8eae4eb22ca1135e53f3e2da6c449fdfe5b492ff)
- [创建请求结构参考](https://github.com/ReaJason/xhs/blob/f4b62d9f8e4078e631fc6e4ec8e430bc711ee9f0/xhs/core.py)：该文件最近相关提交为 2025-07-01，仅据此识别普通点击已产生的新建请求，不调用其签名或私有发布接口。响应解析为保守候选格式，尚未取得真实站点抓包证据；不能解析时保留未知。
- [蚁小二官方接口及账号字段](https://github.com/yixiaoer888/yixiaoer-skill/tree/a2722c6095f57abf2e345dca637bdded44fa34df)：核对 `internal/api/publish.go`、`accounts.go`、`query.go` 与 `skills/yixiaoer/references/query-accounts.md`，采用任务编号、最终状态及平台作者编号；不把 HTTP 成功或任务受理当作已发布。

离线检查覆盖任务持久化、确认摘要、账号错配、素材变化、并发提交、提交结果未知、窗口列表脱敏和标准浏览器输入，另包含命令行真实进程的本地预检、同域导航等待与模拟连接的乱序响应和断线。运行：

```bash
node --import tsx --test packages/core/src/browser-publishing.test.ts
node --import tsx --test packages/core/src/publishing-ledger.test.ts packages/core/src/publishing-safety.test.ts
node --import tsx --test packages/core/src/publishing-workspace.test.ts packages/core/src/publishing-yixiaoer.test.ts server/src/routes/publishing-workspace.test.ts web/src/components/PublishingWorkspacePanel.test.tsx
```

按本轮要求，不打开真实账号、不填写或提交测试笔记，不以离线检查宣称现场发布可用。
