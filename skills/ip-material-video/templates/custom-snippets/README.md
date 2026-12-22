# 高复用 `custom` 交互组件与 SVG 隐喻道具库

当某条视频在 `kind: "custom"` 槽位中需要复用已验收的 2D 矢量隐喻道具或定制交互模块时，直接在本目录沉淀为独立 `.json` 文件，全部自动通过 `--sk-*` CSS 变量继承当前激活皮肤的 3 色与字体（7 套推荐皮肤通用）。

## 现役已沉淀隐喻道具与交互模块（5 个）

| 文件 | `snippet` 名称 | 适用隐喻场景 |
| --- | --- | --- |
| [snippet-retro-crash.json](snippet-retro-crash.json) | `snippet-retro-crash` | 复古弹窗第 3 天报错（临时拼凑崩盘、流程失控、口径漂移） |
| [snippet-badge-peel.json](snippet-badge-peel.json) | `snippet-badge-peel` | 工牌撕便利贴（撕掉表层误区标签，露出底层真实能力/壁垒） |
| [snippet-stack-compare.json](snippet-stack-compare.json) | `snippet-stack-compare` | 单页 vs 堆叠高塔（零散多份副本 vs 1 页唯一真源对照） |
| [snippet-precheck-steps.json](snippet-precheck-steps.json) | `snippet-precheck-steps` | 四步核销步骤条与拨动开关（144 动效 `#068+#059+#004`，支持 `stepTimes` 对齐词时间戳） |
| [snippet-rule-countdown.json](snippet-rule-countdown.json) | `snippet-rule-countdown` | 单层锐利大数警示与双底卡矩阵（144 动效 `#007`，彻底规避 `solid-tape` 滚数重影） |

## 剧本调用方式（`plan.json`）

```json
{
  "id": "b05",
  "kind": "custom",
  "snippet": "snippet-retro-crash",
  "start": 10.0,
  "end": 13.5,
  "transition": "morph-carry",
  "transitionOpts": { "pushUp": true },
  "props": {
    "titleLine1": "临时拼凑的提示词",
    "titleLine2": "撑不过第 3 天就失控"
  }
}
```

- `build_video.py` 与 `stills_sheet.py` 会在运行时自动读取 `templates/custom-snippets/{snippet}.json`、完成 `{{placeholder}}` 安全转义填充并注入 `css` / `html` / `snippetScript`，不写脏原 `plan.json`。
- 命名规范：`snippet-{简短英文名}.json`（含 `id`、`layoutTag`、`defaultProps`、`css`、`html`、`updateScript`）。
