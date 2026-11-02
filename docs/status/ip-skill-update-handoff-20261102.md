# IP 笔记 Skill 更新与新会话交接（2026-11-02）

## 本次实际结果

用户批准依据《AI 内容业务全流程复盘与 Skill 修改方案》修改 Skill，并将配置资料的 Obsidian 写入交给新会话。本次只更新 Skill，未改手机、网络、账号、安装版或知识库，未新增发布或生成新图。

修改来源为 `~/IP内容实操/skills/ip-note-creator/`，Codex 已安装入口指向该目录，不需复制或重新安装。五个文件：

- `SKILL.md`：默认爆款需求接本人案例，默认整页 AI；统一选题、视觉、检查和交付入口，旧事故／演化型留作可选材料。
- `references/ai-cover-memo.md`：统一封面与正文路线，明确旧知识库 current 尚待同步。
- `references/illustrated-note.md`：混排保留为可选备份，参数仅作用于该方案。
- `references/validated-topic-to-own-case.md`：新增来源与本方选题／标题／引入对照、资料匹配、选定后下载与事实身份。
- `references/full-page-ai-note.md`：新增图文配合、持久参考恢复、逐页提示词、看图核对、返修和当前清单。

已核对主文件与引用章节、Codex 软链、旧冲突默认值及持久 ZIP。原 ZIP 哈希未变，两张指定风格参考的字节与 SHA-256 均符合归档清单。保留原稿、混排脚本、样张与备份，不覆盖冻结原件。

通用 Skill 校验器不支持原文件已有的 `context` 和 `when-to-use`，修改前已有此报错。本次保留兼容字段，完整 YAML 解析通过，标准字段隔离校验通过。未进行新会话实际生图复现，不将结构检查写成视觉验收。

源项目已有未提交改动，本次五文件与既有改动重叠，没有把旧改动混入提交。前后快照、差异和各文件哈希保存于工作台本机 `.tmp/ip-skill-update-20261102/` 的 `before.json`、`applied.diff` 与 `receipt.json`，供核对本次范围。

## 提示词一：视频版本测试

复制以下内容到一个新会话：

```text
在 ~/xhsbj 继续两篇 AI 实操选题的视频版本测试。

先完整读取：
1. ~/xhsbj/docs/status/ai-tools-video-handoff-20261102.md
2. ~/xhsbj/docs/status/ip-skill-update-handoff-20261102.md
再读取 ip-material-video Skill、账号表对应账号的现行章节，按该视频流程执行。

两题为：
D04「不会编程，也能做出自己的App！」，爱编程的小西，窗口 5，内容主体是本人有数小账。
D02「Codex有多离谱？小白也能为所欲为」，西里同学，窗口 10，内容主体是本人内容工作台。

先做 D04 可播放样片，再测试 D02。保留原作验证过的读者问题、相似强标题与引入力度，口播和镜头用本人资料承接。按素材与视频 Skill 确定测试规格，写清所选比例、时长与声音方案，产出实际可播放样片，不只给分镜文档。已有素材优先复用，需要新增素材时在现有授权和工具范围内制作，涉及额外付费服务或扩大授权先说明。

交接报告包含两篇完整正文、原作链接和可见互动、Obsidian 来源、18 张最终图以及五处事实修订。逐项核对，原型重绘、需求例句和 AI 示意不称作实机录屏或历史聊天。早期 Claude Code 与后续 Codex 的工作保留归属。现有图文长稿可以重新组织成口播，不必全文照念。

两篇图文已在各自后台核实发布，不重发，首篇也不重发。本次只测试视频，不公开发布，不解除暂停，不改手机或网络，不写 Obsidian，i 人内容后置。交付可播放样片、口播、素材来源与真实／示意说明。
```

## 提示词二：核对配置并同步 Obsidian

复制以下内容到另一个新会话；本会话只准备提示词，没有替其写入：

```text
请在 ~/xhsbj 接续资料沉淀，使用 obsidian-capture Skill。先读项目规范与 ~/Obsidian/PersonalWiki/规范/写作方法论.md。

先完整读取：
1. ~/xhsbj/docs/status/ip-skill-update-handoff-20261102.md
2. ~/xhsbj/docs/status/ip-content-workflow-retrospective-20261102.md
3. ~/xhsbj/docs/status/research-phone-config-review-20261102.md
4. ~/xhsbj/docs/status/ai-tools-video-handoff-20261102.md
并回读 ~/IP内容实操/skills/ip-note-creator/SKILL.md 及本次四份引用，核对当前内容和更新回执，不能只凭摘要宣布已更新。

授权写入以下三个文件，范围仅为本次已完成 Skill 更新、手机配置核对及交接结论：
① ~/Obsidian/PersonalWiki/项目/IP内容实操/AI大字封面-默认模板.md：替换 current 同步区，保留区外内容、原始附件和历史材料。当前默认 AI 大字封面＋整页 AI 图文正文，混排和纯文字保留可选备份；补齐图文配合、真实与示意身份、持久参考恢复及 Skill 细则入口。
② ~/Obsidian/PersonalWiki/项目/IP内容实操/changelog/2026-11-02.md：去重后追加本次 Skill 修改、真实检查结果、未做新生图复现及视频交接，不覆盖旧日志。
③ ~/Obsidian/PersonalWiki/项目/xhsbj/changelog/2026-11-02.md：去重后追加研究手机配置核对、仍缺的根因证据、处理建议和两篇已发布事实，标清配置尚未修改、视频尚待测试。

手机现状会变化，写入前只读核对实际平台映射、AVD 身份、进程和 GPU。报告记录的是 11 月 2 日 22:10：主环境 social-research-35／5560，2 核、3 GiB、实际 Apple M4，已装小红书；xhs 映射指另一套旧环境 social-research-xhs-cn-20261031／5564，SwiftShader 配置，核对时设备已停止。不能将主环境验证外推到专用入口，也不能直接把 ANR 归因于内存或 GPU。当前核对结果与旧采样分别记录。

本次不改手机配置、不重启、不清数据、不改研究代理或断线阻断、不操作账号或发布。如确有必要修配置，先列具体文件、动作、代价和验收方案，另等批准，不把本次知识库写入授权当成配置修复授权。

current 区先 read-current 并生成预览，按 capture.py write 的 replace_zone 协议，携带最新 expected_source_sha256、requires_user_confirmation:true 和 --confirm；本消息授权同范围执行，不重复询问同一范围。日志按既有追加协议处理。遇到哈希变化重新读差异，缺同步区、跨文件或扩大写入范围时先给具体方案。

此前读取《方案/内容产品/IP内容处理-生产流程方案.md》未找到 current 区，不默认改全文，也不把它记成已同步。以上三个文件外只记录可能需要同步的地方，不擅自扩写。

正文写给本人看，用易懂的话保存关键事实、理由与局限，不能只留临时目录链接。当前状态、历史采样、已实施修复与待批准建议分清。写完回读三个文件，报告实际修改位置和仍未完成事项。PersonalWiki 不代跑 sync.sh，不 push，不替我新建会话。
```

## 关联材料

- [两篇完整内容与选题报告](ai-tools-video-handoff-20261102.md)
- [手机配置诊断](research-phone-config-review-20261102.md)
- [全流程复盘与原修改方案](ip-content-workflow-retrospective-20261102.md)
- [旧排版找回索引](note-layout-archive-20261102.md)
