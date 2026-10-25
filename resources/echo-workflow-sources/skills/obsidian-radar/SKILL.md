---
name: obsidian-radar
version: 0.1.0
description: "Obsidian 画像驱动的主动发现引擎。每日基于 PersonalWiki 画像扫描 GitHub / X / 公众号 / YouTube / 播客等多源信息,三层发现机制(L1 订阅 + L2 画像搜索 + L3 关联探索),评分后写入 <当前已授权收件箱>/{日期}.md。触发词:雷达、radar、今日雷达、扫一下信源、发现新信息、雷达配置。"
metadata:
  requires:
    skills: [obsidian-capture, web-access, schedule]
    python_modules: [lark-knowledge-intake/fetchers]
---


## 工作台发行适配

此文为固定版本通用流程说明。所有读取和保存只针对当前使用者明确选择、授权的知识库与目录。通过工作台实际提供的受控操作执行；需要未提供的工具时明确说明依赖。来源示例中的路径不构成授权，也不要求安装作者的全局 Skill 或 Echo 项目。

## 三层发现机制

### L1:订阅扫描

按 `信源.md` 列出的固定清单扫,发现新 URL。

**v0.1 覆盖(P0 优先)**:
- **GitHub API**:
  - Trending:`https://github.com/trending/{language}?since=daily`(HTML 解析)
  - 关注作者 Release:`https://api.github.com/repos/{owner}/{repo}/releases/latest`
  - topic 新 repo:`https://api.github.com/search/repositories?q=topic:{topic}+created:>={N days ago}`
- **RSS**(如果信源里有):curl feed URL → 解析 item

**v0.2 追加**:
- **X**:web-access skill CDP 模式。扫"特定 list" URL / 关键词搜索 URL / 热搜页
- **公众号**:RSSHub URL(如用户自部署) 或 手动贴列表

**v0.3 追加**:
- **YouTube / B 站 / 播客**:官方 API / RSS feed 发现 URL → 提供给抓取层

### L2:画像驱动搜索(动态查询)

**每次 radar 跑时,LLM 读画像.md 实时生成 5-8 条查询词**(不是固定关键词)。

生成 prompt 范式:

> 根据下面这份"我的画像",生成 5-8 条适合今天去搜索引擎和各社交平台搜索的查询词。
> 要求:围绕"当前在做的项目"和"长期关注主题",避开"不感兴趣"列表。
> 每条查询词附一句话解释为什么生成它。
>
> 画像:{画像.md 全文}

L2/L3 需要实际可用的搜索能力；未接入时明确报告不可执行。

然后对每条查询词:
- 调用 WebSearch tool 得到前 10 个结果
- 合并去重后进入评分层

### L3:关联探索(核心差异化,每日一起跑)

**读最近 N 天(默认 7 天)收件箱被勾选的条目** + 当前画像,LLM 生成"今日探索建议"3-5 条。

生成 prompt 范式:

> 下面是用户最近 7 天认可的信息条目(已勾选翻牌):
> {最近收件箱中 status 为 ✅ 的条目列表}
>
> 下面是用户当前画像:{画像.md}
>
> 请推理:这个用户可能**还不知道但应该知道**的东西是什么?
> 生成 3-5 条"探索假设",每条包括:
> - 假设内容(一句话)
> - 为什么这个假设值得探索
> - 如果要验证/扩展,应该去搜什么/看什么
>
> 要求:不是重复已在收件箱的内容,而是**关联推理、类比迁移、反向探索**。
> 例如:用户认可了 A B C 三个工具 → 推理同类还有 D E;用户一直在做 X 但 PersonalWiki 从没提过 Y(Y 是 X 的必要配套)→ 推荐 Y。

**L3 输出放在当日收件箱顶部**,不进入 L1/L2 的评分流程(L3 是假设,由用户勾选决定是否执行进一步探索)。

---

## 评分层

读 `评分标准.md`,对每个候选条目(已抓到正文的)调 LLM 打分:

```
根据"评分标准.md"和"画像.md",对下面的候选条目打分:
{url, title, source, 正文前 2000 字}

输出 JSON:
{
  "scores": {"relevance": 1-10, "novelty": 1-10, "value": 1-10},
  "composite": <按评分标准的公式计算>,
  "reason_short": "一句话理由",
  "summary": "2-3 句摘要",
  "related_project": "<对应项目名或 null>"
}
```

综合分 < 阈值(默认 7.0,见评分标准.md) → 丢弃。

---

## 去重

在评分前做去重检查:

1. **URL 规范化**(去 UTM 参数、去 fragment、统一 schema)后算 hash
2. 查 `<当前已授权知识库>/` 和 `<当前已授权收件箱>/` 最近 30 天,grep 是否已有相同 URL
3. 标题模糊匹配(Levenshtein 距离 < 阈值)
4. 已存在 → 丢弃

---

