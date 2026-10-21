# 使用说明

## 首次连接

本包包含 `runtime/` 中的商品运行代码。Python 需为 3.10 及以上版本，依赖固定在 `requirements.txt`。安装在自己的虚拟环境中，不需要全局安装。

```bash
python -m venv .venv
# macOS / Linux
source .venv/bin/activate
# Windows PowerShell 使用 .venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python scripts/upload.py doctor
```

`doctor` 只检查 Python、运行文件、Playwright、Pillow 和 `lark-cli`，不访问账号或外部服务。程序连接比特浏览器现有 Chromium，因此不自动安装或启动另一个 Playwright 浏览器。飞书 `lark-cli` 需另行安装并加入 `PATH`。

依次配置四项独立连接：

1. 自己的飞书应用或用户授权，确认对应 Base 和表的读取／写入权限，按权限选择 `identity=user` 或 `bot`。
2. 本人的比特浏览器，开启本机 API，选定本人的店铺窗口档案，将窗口 ID 填入 `window_id`。
3. 在该档案中登录小红书千帆，确认配置的店铺名称可见。比特客户端登录和千帆店铺登录分别核对。
4. 按「百度网盘 Skill」提供的说明在自己的客户端配置 MCP。该 MCP 使用自己的百度授权，本商品包不读取 Token，不要求安装某个私人命名的 MCP 连接。

本包不含浏览器档案、登录状态、飞书凭据或百度凭据。不要把凭据加入商品配置、回执或交接包。

已有正式商品的卖家归属从该店铺当前商品的只读结果取得。首次新建草稿若缺少可信卖家配置或已验证的本店铺素材索引，程序会在上传前停止；先通过本店正式商品的只读核对建立素材索引，或在本人的配置中填写已核实的 `seller_id`，再继续原任务。不要用其他店铺的缓存作为身份依据。

## 本地配置

将 `config.example.json` 复制到本人的独立工作目录，例如 `商品工作目录/config.json`，填写自己的 Base、表、商品记录、规格记录、店铺及窗口。保留工作目录用于恢复未知提交，不放在 Skill 源目录中，不把运行回执重新打进分享 ZIP。

`source_shop` 是飞书商品表中的店铺值，`shop_name` 是千帆可见店铺名，两者分别明确配置。`product_id` 填正式平台商品 ID；已有草稿填 `draft_id`，新建时填本人的 `template_product_id`。未使用的模式字段设为 `null`。示例中的 `YOUR_` 内容需全部替换，不代表有效 ID。

`sku_records` 只列本次需要更新的规格记录。改价、名称与发货操作需要 `sku_bindings`，结构为 `{规格记录ID: 当前平台规格名称}`。新增规格时，`existing_sku_records` 列出后台完整既有规格集合，每条需有明确「规格类型」和「平台规格ID」，程序对照实时后台绑定，不读取历史商品目录。

配置默认库存 `1000`、手工上架、不支持七天无理由。价格、活动促销价和图片由本人的资料提供。`promotion-input.example.json` 只示范输入结构，所有价格占位都需要明确填写，不能直接提交。相对文件路径按工作目录解释。图片缓存、运行计划与回执均写入工作目录。

## 图片准备入口

需要新做商品图文时，按 [商品图片制作](product-images.md)「成套制作与发货提示」节准备主图、详情图和脚本规格图。完成图片制作后，将本次确认素材写入本人的商品／规格资料，再执行原有计划、批准与上传流程；单独换配色不触发店铺写入。

## 字段与身份

字段名沿用现有中文资料结构，Base 和表 ID 由本人配置，不自动建表或更改字段。缺少字段时先补齐本人的表结构。

- 商品：`商品标题`、`店铺`、`主图`、`详情图`，可按需提供 `详情页描述`、`默认库存`。
- 规格：`商品记录ID`、`平台规格ID`、`规格名称`、`商品规格价`、`规格图`、`页数`、`规格类型`、`库存`。
- 发货规格：`发货分享记录`、`网盘账号标识`、`网盘对象ID`、`网盘完整路径`。
- 分享：`分享状态`、`分享链接`、`提取码`、`有效天数`、可选 `到期时间`、`网盘账号标识`、`网盘对象ID`、`网盘完整路径`、`关联商品`、`关联规格`。
- 特价结果回写：`已核验促销价`、`特价核验时间`、`执行状态`、`处理结果`。

「发货分享记录」唯一关联一条分享；「关联商品」「关联规格」分别唯一对应本次记录。分享状态必须为「有效」，单值数组也可读取。有限期分享需有未来到期时间，支持毫秒时间戳或带时区 ISO 字符串。一个批次中不同规格不能重复使用同一发货 URL。

## 百度结果交接

「百度网盘 Skill」的 `results.json` 使用 `version=1`，根含 `account_id` 与 `results`。单项有 `task_id`、`account_id`、`object_id`、`path`、`object_type`、`password`、`period_days`、商品／规格关联及完整官方 `response`。

`status=success` 仅表示分享成功，尚未登记飞书。由百度网盘 Skill 的 `register` 或整批 `--register-only` 入口消费该结果，登记后 `status=registered` 并带 `registration.record_id`。登记失败只恢复登记，不能再次创建分享。商品流程随后通过规格关联批量读取飞书已登记结果，再核对归属。

有效的完整 `/s/...` 或 `/netdisk/share?surl=...` URL 保留路径、所有查询参数及百分号编码。URL 中已有 `pwd` 时须与独立码一致。提取码进入默认已确认说明，商品流程不猜码、不拼接剪贴板话术。

## 主图操作与批准

本轮修改主图时先明确操作，保留已经确认的设计：

| 操作 | 作用范围 |
| --- | --- |
| `replace_cover` | 替换首张封面，保留其余后台主图及原顺序 |
| `append` | 保留后台既有主图，按确认顺序追加本轮素材 |
| `replace_all` | 使用已确认的完整清单替换整组主图 |

飞书「主图」字段保存最终完整列表：换封面是新首图加原列表其余图片，补图是原列表加新图片，整组替换是新列表。成功素材同步回执同时记录本轮新增素材、最终列表、源版本和批准指纹。`append`、`replace_cover` 必须通过 `--main-change` 绑定该成功回执，平台只使用本轮新增部分合并一次；`replace_all` 仍使用完整字段。

上游已获授权的图片同步流程提供真实成功结果后，agent 可用包内本地入口生成可携带记录，无需用户填写 SHA 或手造 JSON。上游返回 `main_change_path` 时，使用它指向的实际文件作为 `--sync-result`；也可使用包含 `main_change` 的成功结果文件：

```bash
python scripts/upload.py prepare-main-change --workdir /本人的商品工作目录 --config config.json --sync-result 上游成功同步结果.json --output main-change.json
```

已有完整 `main_change` 时校验后输出；上游提供明确的目标、源版本、操作、批准指纹、旧列表、本轮新增素材和最终回读列表时，由同一公共协议构造。缺少这些依据时停止，不从普通飞书完整字段反推。该入口只写本地回执，不制作图片、不同步飞书、不代替用户批准。实际应用仍重新核对飞书与后台。

计划阶段记录店铺、商品、操作范围、素材来源和既有主图，生成候选批准记录。用户确认计划后，agent 把这次确认衔接为独立批准记录；应用阶段显式指定该记录，不把生成计划当成批准。指纹由程序生成和校验，用户不必手填 SHA。

主图素材变动后原批准失效。首轮准备及提交前重新核对素材来源和既有平台主图，发生冲突时先停下核对，不拿旧批准覆盖新状态。这是提交前检查，不是平台原子比较写入或跨机器锁。

只有本轮包含主图修改时才走此流程。仅改价格、发货或详情图时，不额外要求主图批准。

商品入口使用 `--main-operation {replace_cover,append,replace_all}` 明确操作。先用本人已有的素材字段映射生成只读计划：

```bash
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections main --main-operation replace_cover --field-map 本人的素材字段映射.json --main-change 本次成功同步回执.json
```

本轮目录中的 `main-approval-candidate.json` 是平台主图候选，需向用户展示实际目标、图片和变更范围。用户确认后，agent 将对应记录保存为独立批准文件，并在应用时通过 `--approved-main` 显式指定：

```bash
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections main --main-operation replace_cover --field-map 本人的素材字段映射.json --main-change 本次成功同步回执.json --approved-main 本次已确认主图.json --apply --submit-review
```

`--field-map` 绑定本人已有的附件、版本和就绪字段，不自动创建字段。`--prepare-only` 仅固定输入，不读取旧平台主图，因此不能替代上述候选计划。素材同步面向飞书记录的候选与商品更新面向平台商品的候选归属不同，不能互换为批准文件。

恢复时使用同一任务的成功同步回执；必要时先核对源同步断点和实际记录，再恢复相符回执。回执不含账号凭据，可以随具体任务交接，但不放进通用 Skill 包。换机器也要取得该回执及对应素材、核对目标和版本；缺少回执时不能仅凭飞书完整列表自动继续，本程序不提供跨机器锁。

## 图片续接与页面提示

成功上传的图片保留资源 ID、卖家归属和尺寸证据，恢复时核对后复用。缓存中有条目不等于上传已经成功，未取得明确成功结果时先核查后台，不重复发送未知上传。

页面出现已知提示时按实际可见内容处理。未知弹窗先保存提示和截图等证据，保留受控页面并返回待核对状态；核对完成前不继续点击提交或盲目重试。运行证据仍保存在本人工作目录，不进入 Skill 源目录。

## 命令入口

以下命令从 Skill 目录执行，工作目录与配置均为本人准备的内容。前置核对完成后再加实际修改参数。

```bash
# 只读价格计划
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections price

# 只读详情图计划
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections detail

# 仅改规格名称，保留原发货，不读取分享表
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections name

# 固定本次发货输入，不连接千帆后台
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections delivery --prepare-only

# 获准后，对已有正式商品应用并提交审核
python scripts/upload.py update --workdir /本人的商品工作目录 --config config.json --sections delivery --apply --submit-review --writeback

# 新建：从本人已确认模板准备并保存草稿，首次正式提交在千帆完成
python scripts/upload.py create --workdir /本人的商品工作目录 --config config.json prepare
python scripts/upload.py create --workdir /本人的商品工作目录 --config config.json run --save-draft

# 新增规格：计划阶段只核对，commit才提交
python scripts/upload.py sku --workdir /本人的商品工作目录 --config config.json --sku-record 本人的新规格记录ID --delivery-status ready --mode plan
python scripts/upload.py sku --workdir /本人的商品工作目录 --config config.json --sku-record 本人的新规格记录ID --delivery-status ready --mode commit

# 单品特价：显式填好自己的活动输入，先计划再按授权提交
python scripts/upload.py promotion --workdir /本人的商品工作目录 --config config.json --input 本人的特价输入.json --mode plan
python scripts/upload.py promotion --workdir /本人的商品工作目录 --config config.json --input 本人的特价输入.json --mode commit
```

名称修改后，本轮 `runs/.../bindings-after.json` 保存更新后的名称绑定，后续用 `--bindings` 指定该文件或更新本人的 `sku_bindings`。名称碰撞会在填写前停止。程序不改变平台 SKU ID。

同一店铺的编辑与提交串行，一轮一个受控标签页；同事不要对同店同时启动两份任务。程序只有同机同商品锁，不提供跨机器锁，跨商品的同店任务也按此协作约定排队。目录和分享由百度网盘 Skill 使用四路请求池，商品平台不并发编辑。特价回写独立记录最多两路，并按批统一回读。保存结果未知先核对原断点和后台状态，不能换目录重复提交。

## 版本与验证范围

`SOURCE.json` 记录 `runtime/` 内 14 个公共模块的文件 SHA-256、入口摘要和来源说明。`VERSION` 括号内是这组运行模块的内容指纹，不是 Git 提交号；ZIP 的 SHA-256 另行标识整个交付包。当前交接使用带 `v0.3.0` 和内容指纹的新 ZIP，旧未版本化的 `xiaohongshu-product-upload.zip` 保留为历史版本，不作为本次修补的交接入口。来源是现有商品样机的直接依赖闭包，移除了私人素材生产和字段维护程序，运行时只依赖本人的配置。

原样机已有 macOS 真实商品发货替换与特价回读证据。本次通用化和新店铺配置经过离线测试，不代表同事店铺已登录、已授权或已真实提交。Windows 仅按兼容路径处理，未实机验证。首次使用先在自己的测试商品做只读计划，再按明确范围执行。
