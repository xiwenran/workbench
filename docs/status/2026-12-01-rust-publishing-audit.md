# Rust 重写发布回归核对

以旧版 `7fae30b9` 和恢复补发的 Mac 正式版 `a5f8f8d1` 为对照。旧工作台在保留的发布运行时中安装了补发处理逻辑。只对照界面或 HTTP 路由会漏掉这部分行为。

## 「立即补发」的变化

| 业务行为 | 修复前的 Rust 实现 | 正式版处理方式 |
| --- | --- | --- |
| 处理到期记录 | 点击按钮仅从本地队列选择可执行项。进入「待核对」的原排期无法再被选中 | 查飞书已到期的小红书图文，沿用原记录核对。已同步失败的原任务也可再次选择 |
| 找回蚁小二任务 | 缺任务号时结束跟踪。数字任务号也可能无法读回 | 优先核对原任务号。缺号时读完任务分页，核对账号、标题和创建时间。存在多个候选时保留待核对 |
| 决定补发 | 手动入口无法从未知提交恢复 | 原任务已发布则同步原行，已受理则继续跟踪。明确失败，或原来没有任务号、已过五分钟且完整清单查无对应任务，才按原账号和间隔提交 |
| 确认飞书状态 | 受理阶段未同步「发布中」，部分明确失败的回执因缺任务号也无法同步 | 回写「发布中」「已发布」或「发布失败」，失败原因追加至备注，并从原行读回结果 |
| 显示错误原因 | 提交错误被归为未知，图片上传失败也缺少诊断 | 客户端明确离线时保留拒收原因。其他不确定的请求保留可显示的错误类别，上传失败与已提交分开记录 |
| 随笔记挂商品卡 | 有商品查询和预览，实际提交未附带已确认的商品卡 | 按原飞书行的规格、原账号和旧确认记录复核，并把渠道商品对象附在发布请求中 |
| 笔记标题 | 仅抖音提交沿用原来的标题长度处理 | 两个平台按原规则使用最多 20 个 UTF-16 单位，核对旧任务时兼顾原标题和截断标题 |

正式处理期间，有一条图文已取得蚁小二任务号，飞书回读原行时返回限流码 `1254290`。后续修订让只读查询在限流后稍候重读，写前确认原行仍是同一版本；排队补发期间也会优先跟踪一条已到核对时间的渠道任务。[飞书错误码](https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/create)

旧版实现见 [补发处理](../../scripts/zhifa-publish-recovery.cjs) 及 [发布运行时](../../vendor/zhifa/integration-runtime.mjs)。当前实现见 [排期调度](../../apps/desktop-rust/src/backend/publishing/schedule_scan/prepare/scheduler.rs)、[任务匹配](../../apps/desktop-rust/src/backend/publishing/yixiaoer/receipts.rs)、[原记录提交](../../apps/desktop-rust/src/backend/publishing/schedule_scan/prepare/submission.rs) 和 [飞书回写](../../apps/desktop-rust/src/backend/publishing/schedule_scan/prepare/receipts/sync.rs)。

## 还存在的差异

| 入口 | 核对结果 | 依据 |
| --- | --- | --- |
| 原发布任务 CLI | Electron 提供原任务状态、准备重试、批准、启动四个命令。Rust 发布连接尚未分派这四个命令。正式端实测查询原任务状态返回「当前工作台命令入口尚未支持该操作」 | [旧版命令](../../apps/desktop/src/publishing-cli.ts)、[Rust 命令分派](../../apps/desktop-rust/src/backend/publishing_cli.rs) |
| 账号登录过期或冻结 | 旧版会把已确认的账号问题写入原发布尝试。Rust 在取得提交回执前检查账号并返回错误，工作台会提示核对，这类错误仍没有对应的飞书失败回写 | [旧版发布运行时](../../vendor/zhifa/integration-runtime.mjs)、[Rust 账号检查](../../apps/desktop-rust/src/backend/publishing/yixiaoer/submission.rs) |
| 新笔记挂卡建档 | 本次恢复的是已有商品卡确认记录的笔记。Rust 导入预览的单条输入仍缺少 `productCard`，无法用该入口为新笔记建立同样的确认记录 | [导入预览](../../apps/desktop-rust/src/backend/publishing/import_preview.rs)、[旧版建档](../../packages/core/src/zhifa-integration.ts) |
| 微信扫码绑定 | 现有设置仍调用登录、轮询和连接接口。Rust 提供微信状态和聊天导入接口，旧版扫码绑定的写入接口缺失 | [微信设置](../../web/src/components/WechatSettings.tsx)、[旧版路由](../../server/src/routes/wechat.ts)、[Rust 路由](../../apps/desktop-rust/src/backend.rs) |
| 知识库入库 | 入库页面仍调用导航补链和收件箱完成标记的预览、确认接口，Rust 路由缺少相应处理 | [入库页面](../../web/src/components/KnowledgeIngestPanel.tsx)、[旧版路由](../../server/src/routes/knowledge.ts)、[Rust 知识库](../../apps/desktop-rust/src/backend/knowledge.rs) |
| 操作检查更新 | 设置页中的「更新操作检查」调用旧版的工作流导入接口。Rust 提供操作检查状态，该导入接口缺失 | [设置页](../../web/src/components/EchoRulePanel.tsx)、[旧版路由](../../server/src/routes/echo.ts)、[Rust 路由](../../apps/desktop-rust/src/backend.rs) |

另有两项发布差异。同账号同标题且提交时间紧邻的外部任务，单靠任务清单可能难以区分归属。旧版允许在手动补发时读取无排期的待发记录，当前工作台按已有发布时间选择到期图文。

## 核对范围

使用仓库的 [旧版入口清单工具](../../apps/desktop-rust/inventory.mjs) 枚举出 442 条 HTTP 注册项、20 个桌面回调和 10 个导航项。上表逐项核对了列出的界面、服务实现和发布运行时。清单中还有按运行参数组成的路径和迁入桌面命令的能力；其业务行为仍需逐项核对。发布以外的接口差异按源码记录，此次没有对真实微信账号或知识库执行写入。
