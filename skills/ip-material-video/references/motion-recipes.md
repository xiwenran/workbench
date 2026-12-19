# 动作与转场速查表（144 动效库 `animation-effects`）

本 Skill 共享仓库级 **144 动效库（6 大包：`motion` / `camera` / `ui` / `lp` / `photo` / `motion2`）**。写分镜与渲染代码时，通过 CLI 按语义检索并移植真实源码或精确曲线；所有 SFX 响度统一交由 [production.md](production.md) 中的 `sfx_mixer.py`（10 类三级轻柔响度）控制，不在分镜中手写分贝值。

## 0. 标准调用流程

从 IP 内容项目根目录执行。

```bash
# 按语义检索候选动效（支持中英文关键词）
node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" search "<场景词，如：对比 / 筛选 / 打字 / 拆解 / 切换>"

# 按包浏览全部编号（motion / ui / lp / motion2 / camera / photo）
node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" list --pack ui

# 获取指定编号的完整规格、时序参数与 Canvas 2D 源码
node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" get 087

# 获取对应包的共享 helper 与调色盘（多包共存时各自独立作用域）
node "$(realpath .agents/skills/ip-material-video)/../../vendor/animation-effects/scripts/motion-prompt.mjs" kit lp
```

> 移植说明位于工作台仓库的 `vendor/animation-effects/references/porting.md`。
> - **皮肤自适应铁律**：移植为 `kind: "custom", "pageFile": "./shots/sXX.html"` 时，背景、卡面、文字与强调色必须优先消费舞台注入的 `var(--sk-ground / --sk-surface / --sk-ink / --sk-ink-sub / --sk-accent / --sk-shadow / --sk-title-font)`（`lint_flow.py` 自动巡检），避免写死 `#FFFFFF/#18181B` 导致切母型色差；
> - `templates/keynote-stage.html` 已原生挂载 `scripts/continuous_stage.js`，在 `pageFile` 的 `frame(t, inner, beat, ctx)` 或 `video-clip` 的 `camera` 字段中可直接调用 `ctx.helpers.createCamera([...])` 实现 log-space 平滑连续推镜；
> - Canvas 场景直接复用 `kit + get` 源码并保留 `// Motion Prompt #ID · MIT License` 注释；
> - HTML/CSS/SVG 场景照搬 `get <id>` 的起止时间、缓动曲线与位移比例；
> - **模块级挂载**：列表行、KPI 数字、标签、进度条、弹窗各自挂载微动效并写入 `events.json`，由 `sfx_mixer.py` 同步触发对应档位 SFX；
> - **动效轮换**：相邻两镜轮换主交互模式，整片至少组合调用 **6 类以上** 不同动效。

## 1. 常用高阶动效参考（全库 144 个按语义自由选用）

| 画面动作意图 | 推荐动效与效果 | 节奏与搭配 SFX（响度走 `sfx_mixer.py`） |
| --- | --- | --- |
| **输入指令 / AI 出结果** | `#006 打字机` ＋ `#069 骨架屏` ＋ `#056 Toast 通知` | 打字配 `key_tap`，成品刷出配 `whoosh_crisp`，通知配 `toast_ding` |
| **旧做法 vs 新做法对比** | `#087 前后对比滑块`（中轴拖动对比）或 `#021 翻转`（3D 翻面） | 滑块配 `slider_glide`，翻面配 `whoosh_crisp` |
| **多维度数据 / 模式切换** | `#057 标签页` ＋ `#060 分段控件` ＋ `#061 筛选标签` | `0.35s` 干脆到位，切换配 `switch_toggle`，数值跳动配 `data_tick` |
| **拆解系统 / 多任务并行** | `#143 爆炸图`（按层散开展示结构）＋ `#144 分屏`（多屏并行） | 拆解配 `whoosh_deep`，并行状态叠加 `#125 脉动` |
| **多步流程 / 自动执行** | `#068 步骤条` ＋ `#059 开关` ＋ `#085 涟漪效果` ＋ `#004 线条描绘` ＋ `#007 数字递增` | 每 2–3 秒推进一拍，开关配 `switch_toggle`，推进配 `ui_pop`，数字配 `data_tick` |
| **展开细节 / 隐藏坑点** | `#052 折叠面板` ＋ `#054 工具提示` ＋ `#049 模态框` | 展开配 `whoosh_crisp`，弹窗落定配 `sub_impact` |
| **金句大字 / 关键词登场** | `逐字弹簧入场` ＋ `#005 遮罩揭示` ＋ `#022 扫光` ＋ `#008 动态排版` | 主标落稳配 `toast_ding`，扫光配 `shimmer_sweep` |
| **氛围层持续动势** | `#095 动态渐变` ＋ `#096 漂浮动画`（限小图标/角标）＋ `#083 光标跟随` ＋ `#084 磁吸按钮` ＋ `#094 跑马灯` | 作为底层轻氛围持续运转，保持画面呼吸感 |
| **真实截图 OCR 聚焦** | `#080 荧光笔高亮动画` ＋ `0.45s` 大比例快推稳停（`1.45×–1.65×`） | 坐标来自 Vision OCR，左右留 `≥80px` 安全边，配 `slider_glide` |
| **实景底图动势** | `0.45–0.60s` 进场瞬态落位或 `#016 视差` 分层（不用匀速慢放大） | 动感交给前景主标、圈注与交互组件 |

## 单画布连续运镜（可选）

适合解释同一张界面的几个相邻操作，或从整体关系推到局部证据再返回全景。把各个焦点按真实空间关系放在同一画布上，依次安排全景、推近、停留阅读、移向下一个对象和回拉。每个停留点给出时间和要读的字段，运镜时保持周围参照物可见。跨镜复用同一对象时，沿用分镜的 `carry_from`／`carry_anchor`。

舞台接入现有 HTML 渲染入口 `window.__seek(t)`，以绝对秒数确定画面，随机取帧与顺序播放须得到相同位置。字幕在固定的屏幕层，主体随镜头运动，先在 3∶4 或 16∶9 的字幕安全区上方检查最靠边的焦点。HTML 段用 `render_motion_blur.py`，已有录屏和音轨沿工作台 FFmpeg 封装。macOS 工作台随包的编码器在 `/Applications/工作台.app/Contents/Resources/bin/ffmpeg`。当前渲染脚本会在旧安装位置缺失时按 PATH 查找编码器；这一段用下列命令固定到随包版本。将输入、输出、时长和画幅换成本次分镜的实际值。若命令未列出 ass 滤镜，先核对工作台安装包。

```bash
video_bin="/Applications/工作台.app/Contents/Resources/bin"
"$video_bin/ffmpeg" -hide_banner -filters | grep -E "[[:space:]]ass[[:space:]]+V->V" &&
  PATH="$video_bin:$PATH" python3 ~/workbench/skills/ip-material-video/scripts/render_motion_blur.py \
    "舞台.html" --out "舞台.mp4" --dur 15 --aspect 16:9 --workers 1
```

在 HTML 里加载 `scripts/continuous_stage.js`。关键帧用绝对秒数、场景焦点像素坐标与缩放倍率。停留用时间不同、位置倍率相同的两帧表达；已有 `carry_anchor` 的中心可直接作为下一段起始焦点。

```js
const cameraAt = IPContinuousStage.createCamera([
  { time: 0, x: 480, y: 320, zoom: 1 },
  { time: 2, x: 680, y: 250, zoom: 1.6 },
  { time: 4, x: 680, y: 250, zoom: 1.6 },
]);
window.__seek = seconds => {
  const { x, y, zoom } = cameraAt(seconds);
  ctx.save();
  ctx.setTransform(zoom, 0, 0, zoom, viewCenterX - x * zoom, viewCenterY - y * zoom);
  drawScene(ctx);
  ctx.restore();
  drawSubtitles(ctx, seconds);
};
```

## 2. 镜头衔接（相邻转场轮换）

> **分工说明**：苹果发布会风 HTML 高定动效段默认优先使用 `scripts/keynote_stage.js` 的 **6 种双层自然物理切页**（`ribbon-slide` / `iris-open` / `mask-wipe` / `morph-carry` / `camera-pan` / `zoom-through` 限 1 次，相邻禁重复）；仅传统录屏/静态图 FFmpeg 拼装段参考下表：

| 衔接意图 | 推荐转场 | 耗时与搭配 SFX |
| --- | --- | --- |
| 同场景推进 / 视角切换 | `020 Zoom through` 或 `043 Whip pan` | `0.35–0.45s`，配 `whoosh_deep` |
| 痛点转方案 / 对比切换 | `045 Wipe` 或 `137 Push transition` | `0.40–0.50s`，配 `whoosh_crisp` |
| 切入核心证据 / 真实界面 | `017 Mask transition` 或 `138 Blinds transition` | `0.45–0.55s`，配 `shimmer_sweep` |
| 章节收束 / 片尾定格 | `044 Cross dissolve` ＋ `022 Light sweep` | `0.55–0.70s`，配 `toast_ding` |
