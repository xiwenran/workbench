# 使用说明

## 多店规格批次

尚未确认目标的暂停项可只写 `{"id":"high-paused","enabled":false}`，不会读取配置、素材或访问店铺。重新启用属于清单变化，应对应新一轮明确业务授权，再补齐目标并制定计划。

`scripts/upload.py batch` 串行组织已有正式电子资料商品的新增规格操作。每个商品仍调用原 `sku` 入口，沿用原店铺锁、节奏控制、来源核验和保存后回读。第一阶段不包含新建正式商品、促销或主图更换。

清单和配置放在同一显式工作目录，所有路径可写工作目录内的相对路径，执行时固定为绝对路径。每项任务使用唯一 ID 和原运行目录，暂停项设 `enabled: false`。示例：

```json
{
  "schema_version": 1,
  "batch_id": "middle-20261105",
  "jobs": [
    {
      "id": "shop-a-middle",
      "config": "config/shop-a.json",
      "input": "prepared/shop-a-middle.json",
      "run": "promotion-integration/browser/shop-a-middle-20261105",
      "enabled": true,
      "without_spec_images": true
    }
  ]
}
```

示例只说明格式，店铺、商品、输入及是否关闭规格图须来自本次业务授权。配置内须有 `shop_name`、`window_id`、`product_record`、正式 `product_id` 或 `submitted_product_id`，实际提交所需的其他字段与单商品命令一致。规格输入沿用包含 `skus` 的准备文件，不在清单中粘贴分享链接或凭据。

```bash
python3 -B scripts/upload.py batch --workdir /absolute/workdir --manifest batch.json --phase plan
python3 -B scripts/upload.py batch --workdir /absolute/workdir --manifest batch.json --phase status
python3 -B scripts/upload.py batch --workdir /absolute/workdir --manifest batch.json --phase run --apply
python3 -B scripts/upload.py batch --workdir /absolute/workdir --manifest batch.json --phase recover
```

plan 只读本地资料并冻结清单，status 只展示本地状态，不代表新鲜后台回验。批次文件位于 `runs/batches/<batch_id>/plan.json` 与 `state.json`，清单、规格输入和配置变化会拒绝沿用原批次，不覆盖旧计划。

run 只对没有历史执行现场的新任务发起提交，已有保存断点先调用原 run 的 recover，核验通过后跳过写入。上次执行中断、部分填写、超时、命令失败或结果未知时标为 `needs_reconcile`，批次层不自动清断点、不重新填写、不再次提交。一个店铺失败后仍可继续其他项，后续恢复保持同一工作目录、同一清单和同一 run。

recover 不接受 `--apply`，只读核验已有规格断点，未开始的任务保持 pending。无断点的历史现场保留待人工核对，不能把换新目录当成恢复。新批次只能对应新一轮已明确的业务差异，不能用新编号绕过未知结果或店铺停机。

每个子进程允许 1800 秒，超时后平台结果仍可能未知。批次只读取原执行器的已核验回执，返回的 `new_saved` 是清单内已核验新增规格累计数，不是本次命令又新增的数量。`complete` 包含明确暂停项，须结合各项 stage 阅读，不能据此说所有商品已提交。

素材索引与图片摘要仅在单商品执行进程内复用，后续商品子进程会重新检查。保留一份最近的索引解析结果及有界文件摘要缓存，索引或文件变化失效，身份、文件长度及摘要不符不会冒认匹配。该缓存不取消平台素材核验，也不共享其他店铺的资源 ID。

## 首次连接

本包包含 `runtime/` 中的商品运行代码。Python 需为 3.10 及以上版本（macOS 系统默认 `/usr/bin/python3` 通常为 3.9，须使用自行安装的 Python 3.10+ 创建虚拟环境并通过 `.venv/bin/python` 调用），依赖固定在 `requirements.txt`。安装在独立虚拟环境中，不需要全局安装。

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

字段名沿用现有中文资料结构，Base 和表 ID 由操作人员配置，本程序不自动建表或更改字段。首次在新飞书空间搭建时，可交由飞书 `lark-base` Skill 按下方精确列名与字段类型（括号内为 `lark-cli base +field-list` 返回的底层 `type`）一次性创建三张多维表，每张表总字段数须少于 100：

1. **商品表（`product_table`）**
   - `商品标题`：文本（`text`，必填）
   - `店铺`：文本（`text`，必填，与配置 `source_shop` 一致）
   - `主图`：附件（`attachment`，1～10 张 `.png/.jpg/.jpeg`，单张不超过 5MB）
   - `详情图`：附件（`attachment`，1～100 张 `.png/.jpg/.jpeg`，单张不超过 5MB）
   - `详情页描述`：文本（`text`，可选）
   - `默认库存`：数字（`number`，非负整数，可选）
   - `商品后台链接`：文本（`text`，可选）
2. **规格表（`sku_table`）**
   - `商品记录ID`：**文本（`text`，必填）**——填写所属商品记录的 `record_id` 字符串（如 `recxxxx`），**切勿建为关联字段**
   - `规格名称`：文本（`text`，必填）
   - `商品规格价`：数字（`number`，正数且最多两位小数，必填）
   - `规格图`：附件（`attachment`，开启规格图时每条唯一 1 张图；无规格图模式可留空）
   - `页数`：数字或文本（新建商品必填，无页数资料可填 `0`）
   - `规格类型`：文本（`text`，新增规格 `sku` 模式用于区分单课与打包）
   - `平台规格ID`：文本（`text`，既有正式规格填写千帆后台 SKU ID）
   - `库存`：数字（`number`，非负整数，可选）
   - `网盘账号标识`：文本（`text`，发货校验硬核对类型）
   - `网盘对象ID`：文本（`text`，发货校验硬核对类型）
   - `网盘完整路径`：文本（`text`，发货校验硬核对类型）
   - `发货分享记录`：**单向或双向关联（`link`）**（关联到「分享表」，每条规格唯一关联 1 条有效分享）
   - 特价回写可选字段（仅 `promotion` 命令需要）：`已核验促销价` 为数字（`number`）、`特价核验时间` 为日期（`datetime`）、`执行状态` 为单选（`select`，含选项 `已提交`）、`处理结果` 为文本（`text`）
3. **分享表（`share_table`，与 `baidu-netdisk` 共用）**
   - 文本（`text`）：`分享名称`、`分享唯一键`、`网盘账号标识`、`网盘对象ID`、`网盘完整路径`、`提取码`、`请求ID`、`分享ID`、`备注`、`分享链接`
   - 数字（`number`）：`有效天数`（永久分享填 `0`）
   - 单选（`select`）：`对象类型`（选项：`文件夹`、`文件`）、`分享状态`（选项：`创建中`、`有效`、`待核验`）
   - 日期（`datetime`）：`分享创建时间`、`最近核验时间`、`到期时间`
   - 单向或双向关联（`link`）：`关联商品`（关联「商品表」）、`关联规格`（关联「规格表」）

「发货分享记录」唯一关联一条分享；「关联商品」「关联规格」分别唯一对应本次记录。分享状态必须为「有效」，单值数组也可读取。有限期分享需有未来到期时间，支持毫秒时间戳或带时区 ISO 字符串。一个批次中不同规格不能重复使用同一发货 URL。

## 百度结果交接

「百度网盘 Skill」的 `results.json` 使用 `version=1`，根含 `account_id` 与 `results`。单项有 `task_id`、`account_id`、`object_id`、`path`、`object_type`、`password`、`period_days`、规范化后的顶层交付短链 `link`、商品／规格关联及完整官方原始回执 `response`（`link` 用于交付与登记，`response` 用于回查溯源）。

`status=success` 仅表示分享成功，尚未登记飞书。由百度网盘 Skill 的 `register` 或整批 `--register-only` 入口消费该结果，登记后 `status=registered` 并带 `registration.record_id`。登记失败只恢复登记，不能再次创建分享。商品流程随后通过规格关联批量读取飞书已登记结果，再核对归属。

新登记与商品交付的百度网盘分享链接统一规范化为带自动填充提取码的标准短链 `https://pan.baidu.com/s/1<surl>?pwd=<提取码>`（已登记的旧 `/netdisk/share?surl=...` 或裸 `/s/...` 在核对归属、有效期与独立提取码一致后自动规范化交付，并按分享编号跨规格去重）；URL 中已有 `pwd` 时须与独立码一致。提取码同步进入默认已确认说明兜底，商品流程不猜码、不拼接剪贴板话术。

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

# 新建：从本人已确认模板准备并保存草稿；获本人明确授权后可追加 --submit 直接提交商品并回读正式ID与SKU ID
python scripts/upload.py create --workdir /本人的商品工作目录 --config config.json prepare
python scripts/upload.py create --workdir /本人的商品工作目录 --config config.json run --save-draft
python scripts/upload.py create --workdir /本人的商品工作目录 --config config.json run --save-draft --submit

# 新增规格：计划阶段只核对，commit才提交
python scripts/upload.py sku --workdir /本人的商品工作目录 --config config.json --sku-record 本人的新规格记录ID --delivery-status ready --mode plan
python scripts/upload.py sku --workdir /本人的商品工作目录 --config config.json --sku-record 本人的新规格记录ID --delivery-status ready --mode commit

# 新增规格结果未知：沿用原运行目录只读回验，不重新填写或提交
python scripts/upload.py sku --workdir /本人的商品工作目录 --config config.json --mode recover --run 原运行目录

# 单品特价：显式填好自己的活动输入，先计划再按授权提交
python scripts/upload.py promotion --workdir /本人的商品工作目录 --config config.json --input 本人的特价输入.json --mode plan
python scripts/upload.py promotion --workdir /本人的商品工作目录 --config config.json --input 本人的特价输入.json --mode commit
```

名称修改后，本轮 `runs/.../bindings-after.json` 保存更新后的名称绑定，后续用 `--bindings` 指定该文件或更新本人的 `sku_bindings`。名称碰撞会在填写前停止。程序不改变平台 SKU ID。

新增规格使用 `--input` 批量资料时，名称、类型、价格和库存须与对应规格记录一致。本地规格图按文件字节核对记录中的「规格图版本」；准备程序生成并登记摘要，使用者无需手填。提交前重新读取来源和已登记分享；`delivery_status=test` 仅供预览，提交要求 `ready`。

新增前开启并核对规格图入口，填写后核对完整规格集合及顺序，保留全部旧规格。保存前后比较服务端完整 SKU 字段；多仓库存等无法从当前表单逐项验证的情况会停止保存。提交前检查不是平台原子比较写入，同店仍须串行操作。

`fill` 完成后，同一运行目录的 `commit` 仅核验保留表单和新鲜服务端基线，不重新添加规格。部分填写失败时，`recover` 只核对后台并保留原现场；确认后台未变后，才可处理该任务自己的未保存页面。需重新准备时沿用原工作目录、缓存和连续任务记录。已有保存尝试的断点只能先只读回验，结果不符时保留待核对状态，不自动重提。

`verified` 表示商品保存并通过回读，审核及上架状态以平台为准。截图超时单独记录诊断警告，已持久化的业务结果仍可读取。

同一店铺的编辑与提交串行，一轮一个受控标签页；同事不要对同店同时启动两份任务。程序在同一显式工作目录内持有同机商品锁与同店串行锁，不提供跨目录或跨机器锁，跨商品任务使用原工作目录排队。目录和分享由百度网盘 Skill 使用四路请求池，商品平台不并发编辑。特价回写独立记录最多两路，并按批统一回读。保存结果未知先核对原断点和后台状态，不能换目录重复提交。

## 复用与连续任务控制

远端命令统一经 `scripts/upload.py` 进入。程序在同一显式工作目录中为同一店铺持有串行锁，共享连续任务记录。不同工作目录、其他程序和不同机器不受此锁保护，应共同使用原工作目录并保持其他店铺任务停止。

已核验图片按实际 SHA-256、尺寸、店铺卖家和平台资源编号复用。文件改名或换批次不必重新上传，但仍须在平台素材库核对原资源。仅同名或同尺寸不够证明内容一致；上传尚未完成、资源冲突或无法核验时保留断点，不能把它当作缓存未命中而再次上传。同批相同内容仅传一份，规格引用分别绑定，避免重复点击同一素材卡片造成取消选择。

网盘资料继续消费已登记的网盘对象和分享，不创建分享、不上传网盘文件。每批冻结登记记录，逐 SKU 核对网盘账号、对象编号、路径、商品及规格归属、有效期、独立提取码和说明。默认说明可以提供，但 `delivery_note_confirmed` 必须为真实布尔确认，不由代码自动设为已确认。

同商品常规读取可复用 60 秒页内快照，写入、导航及身份变化使缓存失效。提交前检查和保存后回验使用新鲜读取，不能拿编辑中的表单当作服务器旧状态。

千帆普通读取间隔至少 2 秒，上传和保存共用至少 30 秒的修改间隔；千帆实际远端步骤累计 20 分钟或累计处理 3 个不同商品后，停止对应新步骤并冷却至少 10 分钟。实际时长按外层远端步骤计一次，排除节奏等待、步骤间空闲和只读恢复核验；等待本人回复、排错及本地处理不计时。只读恢复也不更新千帆最后活动时间，避免空闲结束后误触发新一轮冷却。原有未到期冷却保留。`operation_policy` 仅允许收紧默认值。分页的每次实际请求检查对应服务的节奏。

本机比特端口查询、已有窗口连接、表单输入和普通提示关闭只记日志，不进入千帆频率、商品数量或连续预算；窗口列表未返回端口不等于窗口未打开，先核对已有窗口和连接状态。飞书读取和写入沿用独立服务的 2 秒／30 秒间隔，不与千帆修改间隔混用，不占用千帆连续预算。所有服务仍遵守同店串行、未决写入核对及停机保护。

这些数值是本工具的保守起始值，不是平台官方安全阈值。在途上传和保存仍允许完成必要的只读核验；控制不会因到时直接关闭正在提交的页面。恢复运行默认只读，原有 `--resume --apply --writeback` 只有明确结果补写授权时才允许修改飞书的「处理结果」，其余字段和平台修改继续拒绝。飞书结果回写仍受共享停机和自身请求间隔约束，不受千帆冷却和连续预算约束；只读核验不会自动解除任何停机或未到期冷却。

本机同店锁兼容 macOS / Linux（`fcntl.flock`）与 Windows（`msvcrt.locking`）；目录元数据同步在 POSIX 系统调用 `fsync`，Windows 按原子文件替换持久化。

## 日志与停机核对

每次运行在工作目录 `runs/audit/{run_id}/` 新建 `events.jsonl`、`summary.json` 和中文 `summary.md`。事件含时间、顺序、运行编号、店铺、窗口、商品／规格／分享记录编号、资源及内容摘要、缓存命中或失效原因、尝试、实际等待、耗时和核验结果。事件逐条刷新落盘，摘要只属于本次运行，不覆盖或自动删除旧日志。

完整发货链接和提取码仍由原有授权登记及必要运行输入保存，审计只记录登记编号与链接摘要。原始请求头、Cookie、授权信息、任意响应和异常正文不进入新日志；需要诊断时按事件及原断点查看，不以日志内容代替平台核验。

```bash
python3 scripts/upload.py control-status --workdir WORKDIR --config CONFIG
python3 scripts/upload.py acknowledge-stop --workdir WORKDIR --config CONFIG --confirm DIGEST --reason 人工核对说明
```

遇停机先读取状态，检查原商品断点与后台实际结果，再由本轮操作者明确确认后使用该状态摘要解除。摘要用于绑定刚核对的状态，不要求用户手填。解除只影响共享暂停，保留冷却和所有商品、图片上传断点，不构成重新发布授权。冷却期间仍须等待；结果未知不能因更换运行编号或目录而重传。

## 版本与验证范围

`SOURCE.json` 和 `VERSION` 保留原 `v0.3.0` 冻结样机的 14 模块来源快照与当时检查记录，不是本轮新增控制和审计后的完整文件清单。本轮不重发独立 ZIP，不能拿旧包或旧验证数量冒充这次代码；当前运行在审计的 `source_version` 记录本机运行目录全部 Python 源文件指纹，仓库改动另以 Git 提交回溯。该指纹用于排查运行时的磁盘源码版本，不代替平台结果核验或安装验收。

原样机已有 macOS 真实商品发货替换与特价回读证据。本次通用化和新店铺配置经过离线测试，不代表同事店铺已登录、已授权或已真实提交。Windows 仅按兼容路径处理，未实机验证。首次使用先在自己的测试商品做只读计划，再按明确范围执行。

### 明确关闭规格图

本人授权关闭全部规格图时，在 `sku --mode plan` 和 `sku --mode commit` 同时传 `--no-spec-images`（或等价别名 `--without-spec-images`；`create` 子命令同样支持这两个标志）。该选项冻结进请求和计划，关闭规格图开关，不上传或绑定图片；已有规格仅允许图片清空，名称、ID、顺序、价格、库存及明细、发货和启用状态保持原值。新规格仍核验资料版本、价格、库存和独立发货资料。恢复沿用冻结计划，`snapshot`、`recover` 不接受此填写参数。
