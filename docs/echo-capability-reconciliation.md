# Echo 完整能力对账

日期：2026-10-22

源码验收更新：2026-10-23。E24 已补充阅读器实际接线与隔离验收结果；来源盘点基线仍为下列冻结快照，完整接入状态以路线图为准。

本表对应《Echo 完整基础设施融入工作台方案》。完成的是本次明确范围内的静态能力盘点、来源指纹、登记与现役目录交叉检查，以及工作台源码接线对照。运行验收、正式包核验和外部业务操作另行执行。

## 1. 盘点范围与证据

Echo 基线为 `e3882f8`，工作台基线为 `a903007`。盘点期间其他会话推进了工作台提交，本表采用补齐后的实际快照。基线提交之外的现存文件也按实际内容记录，不能仅按提交号复用结论。

盘点纳入 Echo 的 config、scripts、tools、templates、基础技能、Codex 角色与检查注册、知识同步映射，并交叉检查本机已挂载技能的名称及来源。索引共 540 个源码、说明或测试文件，其中 363 个为源码或说明，177 个为测试或样例。文件指纹用于冻结和变化核对，索引不等于逐文件语义审查或执行成功。

规则矩阵已索引 83 条规则；技能端归属登记 43 项；知识同步配置有 21 条映射、6 篇允许文章；知识内容管线 CLI 有 22 个命令。规则和技能分别保留逐项记录，不把声明、存在、启用、依赖就绪和实际执行成功混为一类。

可持续维护的精简基线为 `docs/echo-capability-baseline.json`，正式扫描入口为 `scripts/audit-echo-capabilities.py`。两者纳入仓库维护范围，临时扫描输出清理后仍能核对基本来源变化。详细机器证据保存在 `.tmp/echo-capability-audit-20261022/`：

- `inventory.json`：逐文件 SHA-256、Python 导入和命令入口、规则元数据、登记技能、实际挂载来源及工作台文件指纹。
- `summary.json`：覆盖统计。
- `frozen-source-check.json`：知识捕获当前 5 项固定来源与本机源文件核对，5 项一致；该结果只证明对应源码一致。
- `live-skills.json`：本机技能来源目录清单，具体正文以 inventory 中的已核对版本为准。
- 正式扫描程序包含登记与现役技能差集、来源指纹和规则发现元数据覆盖。默认写临时输出，只有明确指定 `--baseline` 才更新本仓库精简基线；临时 `inventory.py` 保留为本轮早期制作证据，不再作为维护入口。

排除认证内容、私人会话正文、业务正文、依赖目录、构建和 QA 运行日志、备份文件及历史工单。第三方技能和其他项目的完整业务实现不复制进入本轮证据，只登记接口和来源边界。测试和样例计为支持证据候选，没有运行即不算验证通过。

## 2. 对账结论

### 明确补入的遗漏

1. 选题、内容制作、课程大纲、发布包、发布回写及内容使用记录，逐项覆盖知识管线 22 个命令。
2. 捕获类型定义与说明书的防漂移检查，作为同步维护的一部分接入。
3. 受控附件复制、格式和大小限制，作为知识库附件管理接入。
4. 会话审计和验证合同分别适配工作台原生事件，避免将 Claude 工具名称匹配直接用于 Codex。
5. 多端技能挂载的真实差集、跨端执行限制和停用技能的替代路由。
6. 工作成果归集的现有固定试运行合同与期限，保留停用状态，启用前重新确认现行适用性。
7. 辅助执行器的完整执行环境、费用与输入限制，保留原服务选择，不自动替换成内置 AI。
8. Git 提交、推送、合并和切分支相关检查或修复的归属，明确哪些发生在 Echo 维护环境、哪些对应工作台业务接口。

### 当前发现

- 43 项登记技能中，`mp-writer`、`tt-sidebar`、`ppt-kv-workflow` 明确停用；后两项未找到源文件符合空端列表声明，不能作为故障自动安装。
- 本机额外挂载 `teacher-assignment-product`、`teacher-cover-imagegen`、`teacher-image-pdf-designer`、`teacher-pdf-to-editable-ppt`，均未出现在本次 skill-end 登记表。已登记到本次对账，不修改 Echo 登记表，也不推断四端都应启用。
- DeepSeek 辅助执行器的 README 和 run.sh 在当前 Echo 目录存在，但未受该仓库 Git 跟踪。已保留文件指纹，直接从 Git 归档构建会漏掉它；正式导入需明确来源版本及交付方式。
- 本机 Echo 的 post-commit 知识同步兜底开关未开启。接入后保留该事实，不能在安装时自动启用。
- `personalwiki-attach/attach.py` 是受控附件复制器。原脚本存在 `.key` 文件按 Keynote 放行及复制失败后删除新文件的特定实现，工作台适配要服从本轮适用的密钥与删除边界，不能直接把全部行为放开。
- `obsidian-intake` 技能规定只做分析预览；底层管线 CLI 另有受控 apply。产品需要保留这两个入口的权限差异。
- Echo 桥 README 同时包含停用 CLI 和当前通道说明，按现行规则采用有效通道；直接复制旧示例会恢复已停用路径。
- 旧 `.codex/agents` 的 4 份 TOML 已索引为兼容安装资源，不能当作当前桌面端实际模型与派发合同。周复盘和月复盘是两个现有任务，确认写入方式也有差异，逐任务沿现行规则适配。
- 现有知识捕获 5 项固定源码一致，仍依赖本机 Echo 来源及 Python，不能据此认定独立运行资源已齐备。
- 83 条规则中，75 条具备任务发现元数据，8 条不在该发现协议中。基础加载与专项发现分别对账，不能只凭任务查询结果加载全部规则。具体条目已进入精简基线和方案的常驻规则设计。

## 3. 基础设施逐项落点

状态「部分」表示找到对应实现或源码接线，但完整输入输出、独立资源或本轮真实验收尚未成立。「待接入」表示没有在本轮检查范围找到专门接线，通用聊天或可见技能不能替代该能力验收。「维护侧」表示原能力继续有明确归属，以工作台对应服务或维护接口承接，不在启动时执行原全局安装脚本。

| 编号 | Echo 原能力与来源 | 工作台对应实现或缺口 | 接入处理与验收 |
|---|---|---|---|
| E01 | 双端通用核及端侧规则：config/CLAUDE.md、AGENTS.md | 部分：echo-rule-package、EchoRulePanel | 单一来源导入，明确端侧适配；新会话实际加载及旧绑定核对 |
| E02 | 规则矩阵与任务发现：rule-sync-matrix、rule-discovery/query_rules.py | 部分：echo-matrix-audit 及多份 contract 主要检查来源声明 | 补按任务发现规则，核对规则冲突、未知字段与必要上下文 |
| E03 | 推送内容脱敏：pre-push-sanitize 与各端 wrapper | 部分：echo-hook-package、运行包 | 真实推送路径的脱敏拒绝与普通操作不误拦，远端操作仍经授权 |
| E04 | 跨项目、技能入口、知识路由、派发判断 | 部分：固定检查包与宿主服务 | 逐事件及工具路径验证，按实际覆盖表达，不把注册当机械保护 |
| E05 | 纠错、来源、语言与收尾审计 | 部分：检查包、echo-sync-audit | 适配原生事件；审计与阻断分开，保留 Stop 兼容边界 |
| E06 | 双端规则同步、Grok 配置及硬链维护 | 部分：来源矩阵核对；运行配置为独立目录 | 来源维护和运行包更新分别管理；Grok 专属接线保留维护侧归属 |
| E07 | 捕获类型防漂移：check-types-sync、render-types-table、pre-commit | 待接入维护链 | 类型源、代码、说明书同步候选验证，避免更新一处后拒绝读取 |
| E08 | 项目登记、初始化与规范模板 | 部分：项目列表；Echo project-adapter 尚无完整等效操作 | 导入注册关系，预览生成文件和知识项目，受控创建并读回 |
| E09 | 技能端归属、链接检查与管理 | 部分：NativeSkillsPanel、catalog、dependency-check | 登记与实际目录交叉核对，保留端限制、冲突和来源，不自动挂全端 |
| E10 | Claude→Codex 生图桥及原生生图 | 部分：内置做图；原桥属于跨端专用入口 | 普通做图复用现有服务；跨端桥按接口单独验证，不复活停用入口 |
| E11 | 子任务、范围、身份及父任务回报 | 部分：EchoTaskService、ConversationModule | 运行中补充、停止、失败、重开恢复和真实执行身份逐项核对 |
| E12 | 圆桌、审查与文档协作 | 部分：技能可发现和子任务服务 | 适用流程真实调用与结果交接，不能由普通子任务成功推定全部可用 |
| E13 | 跨端信箱、门铃、租约、登记、存活与重启对账 | 待接入等效合同：scripts/scheduler、echo-bridge | 与宿主子任务分别建映射，统一任务归属；不盲目重发和补账 |
| E14 | 终端/桌面历史查找、项目启动：huihua | 部分：原生历史、分支和项目操作 | 平台隔离，用户选定后续接；外部 CLI 通过显式连接操作 |
| E15 | 接续状态与上下文提醒 | 部分：续聊、压缩及用量；未形成 session-state 适配闭环 | 明确项目事项与会话现场，恢复时读现行输入，未知指标不伪造 |
| E16 | 会话抽取及机械证据审计：session_audit | 待接入原生日志适配 | Codex fileChange、exec 和宿主任务事件使用对应适配器，回放样本比较 |
| E17 | 验证合同与证据复用：validation_governance | 部分：规则和任务约定；未见执行器专用接线 | 仅在适用任务检查合同，保留证据前提与失效条件 |
| E18 | ark-worker | 待接入受控连接 | 保留本机 Claude、原服务与敏感输入限制，输出仍为待审材料 |
| E19 | DeepSeek worker | 待接入；两个文件为本机未跟踪资源 | 冻结来源，保留连接、交接、写作步骤及原工具权限和费用选择 |
| E20 | Token Tracker、状态栏及 tt wrapper | 部分：conversation-usage；完整报表未接线 | 真实用量只读接入、来源隔离，配置恢复走受控管理器 |
| E21 | 知识连接与多库 | 部分：KnowledgeLibrary 目前单连接、Markdown 读取 | 多库身份与授权分别保存，读取和写入能力分别显示 |
| E22 | 当前区读取与 Roadmap 定点读取 | 部分：knowledge-current-reader、preparation | 保留 unknown 与选择器约束，普通全文打开走阅读器明确操作 |
| E23 | 分类、关联及受控捕获写入 | 部分：capture-plan、current-capture、save-service | 复用原协议、预览、确认及读回，区外字节保留 |
| E24 | 原文件阅读、编辑、高亮、批注和引用问答 | 部分：真实目录、正文、荧光笔、批注、引用发送及普通正文预览保存已接；切页草稿、标题跳转、原文冲突和撤销连接已隔离验收；保护包 `0071d58` 已安装，正式窗口已核对新阅读器入口 | 真实模型回复与原生完整交互仍待验收；组合区块保存、来源更新与多库继续施工，不计完整交付 |
| E25 | 知识同步映射、区结构检查与写入 | 部分：echo-sync-write-service、target-check | 21 条现有映射逐项按授权验证，来源修改和目标更新分别记录 |
| E26 | 附件复制：personalwiki-attach | 待接入知识附件服务 | 文件类型、大小、目标及碰撞预览，新建复制、原文关联和结果核验 |
| E27 | 资料收件与层级分流 | 部分：knowledge-intake、原规则与辅助来源读取 | 明确链接抓取和正文输入差异，只读建议与 apply 分开 |
| E28 | 已勾选收件箱整理和目录补链 | 部分：knowledge-ingest、inbox-mark 与 MOC | 逐对象写入、成功标记、重复与部分失败，不因零新增误标成功 |
| E29 | 巡检、补链、关系维护 | 部分：knowledge-lint 有范围上限；relations 其他操作未专门接入 | 链接、索引和关系建议分别展示，变更通过对应受控操作 |
| E30 | 已发布文章、个人简介及项目看板维护 | 部分：publication-service、profile-service | 最小发布记录和引用链分别维护，缺历史资料不伪造 |
| E31 | 选题、内容、课程、发布包全管线 | 部分：工作台有相关业务工具；未见 22 命令逐项专用映射 | 逐命令复用或补接，见下一表，保留各产线阶段要求 |
| E32 | 主动发现及雷达资料对象交接 | 部分：流程说明可读；内容雷达为另一业务能力 | Obsidian 雷达与内容雷达保持来源和目标区别，转换对象不自动写库 |
| E33 | 周复盘、月复盘等定期任务 | 待接入任务生命周期 | 分别保留写入意图和必要确认；触发、缺席、补跑、结果与重开恢复可查 |
| E34 | 工作成果登记、证据归集和覆盖核对 | 待接入：work-output 与 registry；现有固定试运行已过期 | 重新明确有效合同，先只读发现，再按批准范围归集 |
| E35 | GitHub 关联、备份与恢复 | 部分：repository-service 当前只读仓库元数据及关联 | 按目标复用脚本，PersonalWiki 手动推送保持；远端和恢复分别核验 |
| E36 | 微信消息桥 | 部分：桌面 worker、服务和设置已有接线 | 同一任务身份贯通，文字、附件、审批与重连实测 |
| E37 | 飞书桌面桥、团队连接与知识交接 | 部分：lark 连接；独立飞书桌面桥未等同工作台引擎 | 身份和目标隔离，逐项适配原生桌面接口，消息授权与真实回读 |
| E38 | 清理授权、空间与日志维护 | 部分：原共享脚本与工作台应用资源维护 | 精确对象、废纸篓和恢复方式，保留清理原有批准与归属 |
| E39 | 全局安装、端配置和版本维护 | 维护侧：scripts/install.sh、各端适配 | 拆分为工作台资源安装、应用更新及显式外部端连接 |
| E40 | 外部业务技能和第三方连接 | 部分：技能发现和连接就绪检查 | 逐产线列资源、执行环境、账号及输入输出，连接就绪不算执行成功 |

## 4. 内容管线 22 命令对账

来源为 `scripts/obsidian_pipeline/cli.py` 的实际 argparse 命令。下表说明目标落点，不声明已经调用原 CLI。当前专用知识服务只覆盖部分业务语义，其余需逐项比对后复用。

| 命令 | 原用途 | 工作台落点与当前判断 |
|---|---|---|
| source-object | 将 URL、文件或正文转换为标准资料对象 | 收件输入；已有正文服务，需补来源对象一致性 |
| route | 资料目的地与层级判定 | 收件分析；已有枚举核对，需完整语义与失败分支核验 |
| draft | 按判定生成知识草稿 | 会话草稿预览；已有局部实现，按字段核对 |
| handoff | 生成飞书交接对象 | 飞书待处理建议；不等于调用飞书 API |
| dedupe | URL、哈希与指纹查重 | 入库前检查；需与当前重复判断对照 |
| tool-audit | 渠道工具候选与失败模式 | 任务内部按需检查，待适配 |
| sqlite-assess | 是否需要 SQLite 的规模评估 | 内部按需诊断，待适配；不作为阅读前置 |
| retrieve | 知识候选与片段召回 | 搜索和 AI 引用；已有搜索，召回语义需比对 |
| topic-flow | 选题状态流转 | 选题任务；待专用接入 |
| evidence-cases | 召回来源、笔记和项目记录案例 | 制作任务的资料引用；待专用接入 |
| topic-suggest | 根据资料提出选题建议 | 现有内容会话；待来源和输出合同适配 |
| content-draft | 统一短文案草稿 | 内容制作；与现有工具对照后接入 |
| topic-card-draft | 将所选题目转为卡片草稿 | 笔记制作；保留原选题身份和版本 |
| course-outline | 生成教程课程大纲 | 内容会话内按需求运行，待接入 |
| card-render | 配图流程的预检 | 做图前检查；原能力为 preflight，不能计为已生成图片 |
| usage-artifacts | 形成内容使用的产出记录 | 项目成品和来源关系，待接入 |
| publish-package | 形成文案、配图状态和清单 | 成品包；制作完成与实际发布分别标记 |
| publish-status-suggest | 提出发布状态回写建议 | 发布后维护；建议不直接变成发布成功 |
| publish-backfill | 形成发布记录及引用链 | 与 publication/profile 服务逐字段对照 |
| mvp-recall | 最小召回联调验收 | 内部必要验收，不新增用户工具按钮 |
| intake | 端到端资料处理 | 原 obsidian-intake 技能只读预览；后续保存另走授权接口 |
| apply | 确认后执行允许的写入 | 沿原层级和对象边界执行；不能借通用编辑权限扩大批量写入 |

## 5. 接入和维护的确定选择

### 单一来源与运行包

Echo 仓库继续维护规则、脚本、类型和登记关系；工作台维护业务界面与执行适配。应用数据目录保存经过验证的运行包和用户配置。用户对知识同步区提出修改时先形成来源变更建议；普通内容修改只进入其正式知识文件。运行包本身不成为另一份人工维护的规则源。

采用「来源变化检测 → 冻结候选 → 适配及依赖检查 → 定点回归 → 空闲切换」更新流程。关联规则、脚本、类型和资源必须在同一候选清单内兼容。来源更新提示、候选已验证、已启用、会话已采用分别展示。候选失败保留当前可用包；旧任务使用旧版本完成，只有任务结束后才回收对应资源。恢复旧包前核对数据版本，不能用二进制回退冒充数据回退。

### 同一任务与多执行端

桌面、手机和后台共享任务身份，分别保存请求、执行尝试及事件身份。一个副作用由一个明确执行者负责，重发沿用原请求身份。状态至少区分准备、待授权、运行、待核实、成功、失败、已停止和部分完成。原信箱、宿主子任务、远端桥各自保留真实执行标识，通过映射关联，不伪装成同一种原生来源。

超时、断线、重开后先读取执行记录、产物及必要外部状态，结果未知保持待核实；停止发到准确执行尝试，已产生结果仍需对账。下一步只处理明确未完成对象。审批集中于当前任务中真正需要的变更，一次批准在其明确范围内持续有效。

### 执行器与后续维护

原确定性脚本继续用确定性输入输出。原使用外部 AI 的执行器保留服务、模型、费用和工具边界；替换为内置引擎时另外形成适配比较，不静默切换。每项资源保留来源版本、平台、依赖、许可证、配置入口、输出位置和原问题样本。Echo 新增或废弃能力时，对账表出现增量差异，下一次更新处理变化项，不能继续依赖本次固定数字。

## 6. 知识库设计补齐

- **区块保存。** 打开时识别普通正文、current 区、映射生成区和受保护规则。编辑器按原文版本生成差异；current 和映射区按各自服务保存，混合变更统一预览并逐对象记录。保存失败保留草稿与未完成差异，禁止用整篇覆盖绕过区域协议。
- **原文并发。** 应用内部按目标串行；写前再次检查外部版本，保留修改前后字节与必要恢复副本。外部编辑器不遵守工作台锁，原子替换本身不保证跨编辑器互斥；读回、变化监测和恢复记录一起处理未能排除的竞争，不能声称绝不会冲突。
- **来源修改。** 摘要或转述不能反推唯一来源。先区分个人补充、目标展示修订、来源规则变更，再提出具体源差异。个人补充放在可编辑正文；来源变更按规则批准并更新对应目标。
- **文档身份。** 库连接保存稳定身份，文档目录登记工作台文档标识、相对路径及内容版本。应用内重命名维护身份，外部移动只在唯一可靠匹配时关联。相同内容的复制件不自动并为同一文档，不能确认时请用户选择并保留旧标注。
- **阅读会话。** 对话归属知识库工作区中的明确会话，当前文章是可变阅读上下文，引用是发送时固定的来源快照。切换文章保留会话、草稿及显式引用，界面显示下一条消息依据，支持另开对话。会话不因切页而混用隐含全文。
- **权限与引用。** 发送、重新取文和来源跳转都复核当前授权。撤销连接后停止新读取，保留的历史引用按历史数据权限处理；展示缓存不能被当成仍有访问权，也不自动把整个原库内容发给 AI。
- **飞书与文件格式。** 首条可编辑路径为本地 Markdown；图片和附件由受控读取及复制承接。飞书使用独立账号、对象标识、版本和接口，不套用本地路径保存。PDF、Word 等资料可以作为附件或经现有导出流程预览，不把支持附件等同于支持原格式正文编辑。飞书阅读和写入都有单独验收条目，缺失时保持未完成。

## 7. 开发顺序与覆盖检查

先完成本表对应的静态对账，再建立最小真实任务：项目识别 → 规则和执行器 → 读取知识 → 生成或手动修改 → 保存 → 同步一个指定目标 → 核验 → 重开继续。运行包、任务归属和知识保存边界先沿此路径落地，界面分批扩展。随后逐行接入其他能力，最后统一正式应用验收。

本轮文档补充不算任何一项业务运行通过。进入开发前以本表、方案和来源指纹为基线；源或目标发生变化时只复核受影响部分。实现收尾逐条回指实际入口、运行版本、动作及结果证据，保留阻塞项及解除条件。

### 复审与分享要求的补充

方案已补齐常驻基础规则与任务发现的关系、同页多个区域保存的预期版本序列，以及精简基线和正式扫描程序的长期归属。同页保存仍调用对应协议，第二步从第一步的已核验版本继续，失败后只处理未完成差异。

分享版本需要把可合法分发的脚本、平台运行时、字体模板和直接依赖一并准备，接收方通过自己的账号和知识库首次配置完成使用。作者个人目录、知识正文、账号与私人项目登记不进入分发包。新增规则、脚本实现更新、复用接口的新能力，以及需要新权限或交互的能力分别走资源更新或应用升级，不承诺任意脚本能直接自动接入。资源、协议、许可与干净环境验证均纳入正式交付。

## 8. 来源目录与技能逐项索引

下列索引由本轮冻结清单生成。来源目录列出能力归属，规则逐条元数据在机器清单中，技能逐项列明来源状态及接入要求。

<!-- audit-index:start -->
### 来源目录覆盖

| 来源组 | 索引文件数 | 能力归属 |
|---|---:|---|
| `.agents/skills/codex-image-gen` | 3 | E09、E40；逐技能见下表 |
| `.agents/skills/doc-coauthoring` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/huihua` | 7 | E09、E40；逐技能见下表 |
| `.agents/skills/memo-note-production` | 11 | E09、E40；逐技能见下表 |
| `.agents/skills/mp-writer` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/note-production` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/obsidian-capture` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/obsidian-intake` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/obsidian-lint` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/review` | 2 | E09、E40；逐技能见下表 |
| `.agents/skills/roundtable` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/session-state` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/skill-manager` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/subagent-dispatch` | 1 | E09、E40；逐技能见下表 |
| `.agents/skills/team-feishu` | 5 | E09、E40；逐技能见下表 |
| `.agents/skills/tech-doc-style-chinese` | 5 | E09、E40；逐技能见下表 |
| `.codex` | 1 | E04、E05 |
| `.codex/agent-prompts` | 8 | E11、E12 |
| `.codex/agents` | 4 | E11、E39；旧版兼容资源，不直接作为桌面运行身份 |
| `config` | 6 | E01、E02、E08、E09、E33、E34 |
| `config/grok-hooks` | 3 | E04、E06 |
| `config/scheduled-tasks` | 2 | E33 |
| `docs` | 1 | E25 |
| `scripts` | 5 | E03、E38、E39 |
| `scripts/codex` | 9 | E03、E04、E05、E06、E20 |
| `scripts/codex-bridge` | 1 | E10 |
| `scripts/echo-bridge` | 7 | E13 |
| `scripts/feishu-bridge` | 7 | E37 |
| `scripts/grok` | 3 | E04、E06 |
| `scripts/hooks` | 7 | E03、E06、E07、E15、E25 |
| `scripts/obsidian_capture` | 11 | E07、E22、E23 |
| `scripts/obsidian_lint` | 13 | E29 |
| `scripts/obsidian_pipeline` | 58 | E27、E31 |
| `scripts/obsidian_radar_bridge` | 8 | E32 |
| `scripts/obsidian_relations` | 12 | E28、E29、E30、E37 |
| `scripts/obsidian_router` | 30 | E27 |
| `scripts/personalwiki-attach` | 1 | E26 |
| `scripts/project-adapter` | 7 | E08 |
| `scripts/rule-discovery` | 1 | E02 |
| `scripts/scheduler` | 13 | E13 |
| `scripts/session_audit` | 5 | E16 |
| `scripts/shared` | 20 | E03、E04、E05、E06、E09、E38 |
| `scripts/sync-obsidian` | 3 | E25 |
| `scripts/tests` | 73 | 测试支持，不能作为已运行证据 |
| `scripts/token_observer` | 5 | E20 |
| `scripts/validation_governance` | 1 | E17 |
| `scripts/work-output` | 18 | E34 |
| `templates` | 3 | E08、E09 |
| `tools/ark-worker` | 2 | E18 |
| `tools/deepseek-worker` | 2 | E19 |
| `tools/tt-wrapper` | 1 | E20 |
| `tools/wechat-bridge` | 146 | E36 |

### 登记技能覆盖

本表覆盖 43 项登记技能。列出的端是登记可见范围，实际运行能力仍由技能正文、原生发现和依赖决定。全部技能的工作台真实调用在本轮均未验收。

| 技能 | 登记端 | 源码状态 | 接入归属与必要条件 |
|---|---|---|---|
| `memo-note-production` | claude、codex、grok | 源存在；已登记 | E40；文稿、排版脚本、字体和模板资源 |
| `note-production` | claude、codex、grok | 源存在；已登记 | E40；按项目和素材分流，落到真实业务产线 |
| `team-feishu` | claude、codex | 源存在；已登记 | E37、E40；团队独立身份和逐批写入确认 |
| `obsidian-capture` | claude、codex、grok | 源存在；已登记 | E22、E23；复用现行 capture 与分类关联 |
| `obsidian-intake` | claude、codex、grok | 源存在；已登记 | E27；全程只读分析预览，保存另行授权 |
| `obsidian-lint` | claude、codex、grok | 源存在；已登记 | E29；只读巡检及原依赖 |
| `doc-coauthoring` | claude、codex、grok | 源存在；已登记 | E12、E40；文档协作流程和真实文件交付 |
| `review` | claude、codex、grok | 源存在；已登记 | E12、E17；按实际风险及原要求触发 |
| `roundtable` | claude、codex、grok | 源存在；已登记 | E12；保留角色任务和综合决策结果 |
| `skill-manager` | claude、codex、grok | 源存在；已登记 | E09；来源与归属检查、维护操作按范围执行 |
| `subagent-dispatch` | claude、codex、grok | 源存在；已登记 | E11、E13；区分通道、执行环境、身份与范围 |
| `session-state` | claude、codex、grok | 源存在；已登记 | E15；状态有效期和明确接续条件 |
| `tech-doc-style-chinese` | claude、codex、grok | 源存在；已登记 | E01、E40；写作规则及配套参考一起提供 |
| `codex-image-gen` | claude | 源存在；已登记 | E10；仅 Claude 可见的跨端桥，Codex 原生生图另走现有入口 |
| `mp-writer` | claude、codex、grok | 源存在；已停用 | 停用，触发时路由 ip-note-creator |
| `huihua` | claude、codex、grok | 源存在；已登记 | E14、E20；平台历史隔离，续接和外部启动分别处理 |
| `ip-note-creator` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `teacher-script` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `teacher-core-jiaoan` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `teacher-ppt-redesign` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `teacher-product-assets` | claude、codex、grok | 源存在；已登记 | E34、E40；登记与查询，原技能不执行 Git |
| `teacher-note-production` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `teacher-content-pipeline` | claude、codex、grok | 源存在；已登记 | E40；保留各阶段用户确认门 |
| `teacher-beikegao` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `rongjing` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `zhifa-upload` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `material-exporter` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `ppt-notes-pipeline` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `lark-knowledge-intake` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-upgrade` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-lint` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-research` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-format` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-sync` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-allin-intake` | claude、codex、grok | 源存在；已登记 | E37、E40；外部飞书项目资源、账号和实际目标单独验证 |
| `lark-knowledge-allin-transcript` | claude、codex、grok | 源存在；已登记 | E37、E40；原限定 Claude 执行，保留模型和质量检查合同 |
| `media-crawler` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `jina-reader` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `obsidian-radar` | claude、codex、grok | 源存在；已登记 | E32；L1 与 L2/L3 分别接入，后两层原限定 Claude |
| `obsidian-wiki` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `agently-mail` | claude、codex、grok | 源存在；已登记 | E40；外部业务源、脚本、资源、账号及执行合同逐产线验证 |
| `tt-sidebar` | 无 | 源未找到；明确停用 | 停用且 ends 为空，源缺失符合声明 |
| `ppt-kv-workflow` | 无 | 源未找到；明确停用 | 停用且 ends 为空，保留原专用环境 |

### 现役目录差集

| 已挂载但未登记的本地业务技能 | 处理 |
|---|---|
| `teacher-assignment-product` | 已纳入 E40；冻结现有来源，开发时核对实际端归属和资源，不自动补全局登记 |
| `teacher-cover-imagegen` | 已纳入 E40；冻结现有来源，开发时核对实际端归属和资源，不自动补全局登记 |
| `teacher-image-pdf-designer` | 已纳入 E40；冻结现有来源，开发时核对实际端归属和资源，不自动补全局登记 |
| `teacher-pdf-to-editable-ppt` | 已纳入 E40；冻结现有来源，开发时核对实际端归属和资源，不自动补全局登记 |

外部或尚未归类来源的技能已保留在 `live-skills.json` 中。安装的第三方工具或技能不自动成为 Echo 自研能力，也不因出现即增加全部业务开发范围；本次必需能力沿实际依赖接入，其他现役技能保留原发现与调用入口。

### 规则矩阵覆盖

| 规则分类 | 条目数 | 对账归属 |
|---|---:|---|
| `code_quality` | 1 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `codex_mechanism` | 1 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `communication` | 6 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `mechanism` | 3 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `obsidian` | 6 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `process` | 23 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `project_management` | 1 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `quality` | 1 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `review` | 2 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `safety` | 5 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
| `workflow` | 34 | E01—E07、E11—E17 及对应业务；逐条 ID 与 source_of_truth 已索引，运行覆盖待核验 |
<!-- audit-index:end -->
