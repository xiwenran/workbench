# 小红书千帆店铺运营工具使用细则

本文档承载 `xiaohongshu-shop-ops` 的命令参数、配置格式与实操排障细则，供日常调用与工作台分发给其他成员时查阅。

## 环境与店铺配置

运行依赖 Python 3.10+ 与 `playwright`（连接本机已安装的比特浏览器内核，无需额外下载 Chromium；macOS 系统自带 `/usr/bin/python3` 通常为 3.9，建议使用 Python 3.10+ 建立独立虚拟环境并通过 `.venv/bin/python` 调用）：

```bash
python3 -B scripts/shop_ops.py doctor
```

支持两种店铺配置方式（二选一，不可混用）：

1. **先确认数据存放目录（`--workdir`）**：
   - 若用户已提供显式 `--workdir` / `--archive-dir`，或本机已有规范好的导出目录配置（如外部工作区配置文件或自有批处理脚本），直接复用，不覆盖原有目录结构。
   - 若为新成员首次使用、未指定保存目录，AI 在执行首次拉取前必须先询问用户希望将数据存放到哪个本地目录（可提供 `<当前商品工作区>/店铺数据/` 作为默认选项），确认后再落盘，绝不写入 Skill 目录内。
2. **直接复用工作台 `店铺窗口.json`（推荐）**：包含 `bitBrowserUrl`（如 `http://127.0.0.1:54354`）与 `windows` 列表，每项含 `windowName`、`windowSequence`、`windowId` 及可选的 `qianfanShopName`（千帆页面右上角真实显示店名）。
   - 自动查找顺序：`--windows-file` 显式路径 → 环境变量 `XHS_SHOP_WINDOWS_FILE` → `--workdir/店铺窗口.json` → `~/Documents/内容工作台/业务资料/商品管理/店铺窗口.json`。
   - 先只读列出可用窗口：
     ```bash
     python3 -B scripts/shop_ops.py list-windows
     ```
3. **独立单店 `--config config.json`**：复制同目录 `config.example.json` 到外部 `--workdir` 内并填好 `shop_name`、`window_id`、`bit_api`。

如需脚本在窗口未打开时自动单次拉起比特窗口，附加 `--auto-open`（若 `/browser/open` 响应超过 20 秒超时，脚本会自动补查 `/browser/ports` 复用已启动端口，不会循环重复开窗）。

## 订单导出命令

快捷时间窗支持：`last_1d`、`last_7d`、`last_30d`、`this_month`、`last_month`、`last_6m`；自定义范围使用 `--start-date YYYY-MM-DD --end-date YYYY-MM-DD`。

```bash
# 按自定义月份导出订单并归档到 ~/Downloads/小红书订单/YYYY-MM/
python3 -B scripts/shop_ops.py orders-export \
  --workdir /你的外部工作目录 \
  --window 店铺备注名或序号 \
  --start-date 2026-11-01 \
  --end-date 2026-11-30 \
  --auto-open
```

关键行为说明：

- 导出前先填入完整带时分秒的下单时间并点「查询」，回执中的 `date_filter_result` 会记录筛选前后的 `before_total` 与 `after_total` 供核对。
- 自动点选「导出订单 → 按查询结果导出」并确认常规隐私加密提示弹窗，等待「导出进度」走完 100% 自动捕获下载，并同步兼容比特浏览器默认下载目录 `~/Downloads/{windowSequence}/`。
- 若弹出二次验证（短信／扫码／滑块），脚本自动切到前台并暂停最多 `--verify-timeout`（默认 300 秒）等你手动完成。

## 千帆数据导出命令

`--modules` 默认拉取全部三项，也可按需逗号组合：

- `overview`：数据总览（`/app-datacenter/overview`），提取核心经营卡片、商品榜与原表。
- `note_attribution`：笔记成交归因（笔记 `/app-datacenter/note-data/goods` + 成交分析 `/app-datacenter/business-overview`），便于和发布台账、互动数据拼表归因。
- `product_search`：商品卡与搜索流量分析（商品流量 `/app-datacenter/flow-overview` + 商品卡 `/app-datacenter/goods-card` + 搜索总览 `/app-datacenter/search-overview` + 引流搜索词 `/app-datacenter/search-overview/words`），对可见表格自动标注高曝光低点击与高点击低转化候选。

```bash
python3 -B scripts/shop_ops.py datacenter-export \
  --workdir /你的外部工作目录 \
  --window 店铺备注名或序号 \
  --modules overview,note_attribution,product_search \
  --range last_7d \
  --auto-open
```

产出落盘在 `--workdir/exports/datacenter/YYYY-MM-DD/{shop_name}/`（含原表 `.xlsx` 与汇总 JSON）以及本次运行目录的 `datacenter-api-json/`（仅保留白名单业务数据接口 JSON）。

## 店铺分类装修命令

本地分类规则表格式示例（存于外部工作目录，不放进 Skill 包）：

```json
{
  "shop_name": "你的千帆显示店名",
  "categories": [
    {
      "name": "英语课件",
      "products": [
        {"product_id": "68e72ad04096550015a5255f", "title": "可选标题备注"}
      ]
    },
    {
      "name": "初中语文",
      "products": [
        {"product_id": "6968f3a644a6c90001558af3"}
      ]
    }
  ]
}
```

三段安全执行步骤：

```bash
# 1. 本地预检（校验 5 字上限、不重名、至少 2 个非空分类）
python3 -B scripts/shop_ops.py category-decorate \
  --plan /你的外部工作目录/category-plan.json \
  --mode plan

# 2. 页面自动建分类并按商品 ID 勾选商品，停在「提交」前截图并保留页面供核对
python3 -B scripts/shop_ops.py category-decorate \
  --workdir /你的外部工作目录 \
  --window 店铺备注名或序号 \
  --plan /你的外部工作目录/category-plan.json \
  --mode draft --keep-page

# 3. 核对无误后，可在保留页面手动点「提交」，或显式命令提交上线
python3 -B scripts/shop_ops.py category-decorate \
  --workdir /你的外部工作目录 \
  --window 店铺备注名或序号 \
  --plan /你的外部工作目录/category-plan.json \
  --mode apply --submit
```

## 本地预聚合与工作台看板刷新

每次导出订单或千帆数据中心完成后，运行内置零依赖聚合脚本，会在 `<数据目录>/digest/` 下生成 `latest.json` 与 `latest.md`，工作台「运营数据 → 店铺数据」看板会直接读取展示：

```bash
python3 -B scripts/summarize_shop_data.py --data-dir /你的外部数据目录
```

- 建议将订单归档放在 `<数据目录>/orders/`、千帆数据中心导出放在 `<数据目录>/datacenter/<YYYY-MM-DD>/<店铺名>/`，即可开箱自动汇总。
- 若使用自定义目录，可在工作台「运营数据 → 店铺数据」右上角选择该目录一次，之后自动持续读取。

## 排障与多店节奏

- **多店串行执行**：多店批跑时按店铺逐个依次执行，不要同时并发拉起多个比特窗口，并保持默认只读间隔（`read_interval_seconds >= 2`）。
- **页面过期提醒**：多标签页续期登录凭据时千帆会提示「您已在其他页面切换了账号，请刷新」。本工具在只读导出中允许自动刷新 1 次并复核 `shop_name`；若连续过期或跳回登录页，需先在该窗口手动重新登录。
- **失败留证**：任意异常都会在当次运行目录写入 `failure-visible.png` 与 `failure-visible.json` 并保留现场标签页，便于定位是按钮文案变更还是验证拦截。
