# 苹果式视频视觉与动效基准

西里于 2026-11-17 认可这批 Apple 中国官网参考，作为视频制作共用的视觉与动效基准。各风格按自己的视觉规范调整字体、色彩、材质和用光。包含 55 张官网实截、16 段动效和 5 段滚动浏览，制作时优先查看[完整版式与动效库](layout-motion.html)，每页都能看到原图、实际动作与来源。早期静态参考见[已收录的 62 张图册](../2026-11-17/index.md)。

![首页与产品页的深浅视觉对照](苹果官网深浅视觉对照.png)

[按镜头用途选](layout-motion.html#by-shot) · [本批素材清单](media-index.json) · [官网排版实测](measurements.json)

## 制作时先看什么

1. 先打开对应的完整官网构图与动效，定明暗、主体占位、留白、字色、字重和阅读层级。首页浅色示例采用 `#F5F5F7` 底、`#1D1D1F` 主字，深色示例采用 `#000000` 底、`#F5F5F7` 主字。首页主标题 56 px，Air 和 iPad Pro 64 px，PROLED 80 px，所选网页样本均为 600 字重。字号与行高按实际 16:9 成片重排。
2. 在[共用版式库](../../layout-catalog.md)选合乎这一镜理解目的的构图。进入[完整版式与动效库](layout-motion.html)连看展开、对焦和落位，打开关键帧比较静态关系。
3. 按[动画图库的选择方法](../../motion-recipes.md#从图库选择动作)，根据口播选择镜内动作和衔接，记录图库编号或实际复用的动作，以及开始、聚焦和停留。内容适合静止时留足阅读时间。

用用户提供的真实截图，或由 Codex 实际操作截图和录屏。设备形态能帮助理解时使用样机，精读时切回正视截图或局部。成片 1920×1080，官网录屏 1440×810，完整章节原比例查看。样段核对实际编码画面与播放画面，XDR 参考直接以 GIF 显示，完整动作保留 MP4。

## 版式选择

| 版式 | 用途 | 可借用的实现 | 动态参考 |
| --- | --- | --- | --- |
| [单主体首屏](layout-motion.html#hero) | 一项主题或一个结果 | 主窗口与标题可从 desktop 起步，入场时点按口播设置。 | [GIF](%E7%B4%A0%E6%9D%90/pro/proled-hero-entry.gif) · [完整短片](%E7%B4%A0%E6%9D%90/pro/proled-hero-entry.mp4) |
| [功能逐项展开](layout-motion.html#steps) | 解释同一窗口的多个入口或功能 | 状态切换可借 states，侧栏和主图的联动按本篇构图。 | [GIF](%E7%B4%A0%E6%9D%90/pro/proled-display-click-sdr.gif) · [完整短片](%E7%B4%A0%E6%9D%90/pro/proled-display-click-sdr.mp4) |
| [并排对照](layout-motion.html#compare) | 比较两种方法或两个结果 | 布局可从 difference 起步，画面进出按两侧关系编排。 | [GIF](%E7%B4%A0%E6%9D%90/desktop/mac-studio-scroll.gif) · [完整短片](%E7%B4%A0%E6%9D%90/desktop/mac-studio-scroll.mp4) |
| [关键数据网格](layout-motion.html#metrics) | 让观众读清两项以上可比数值 | 少量并列维度可参考 three，多行网格按实际数据排版。 | [GIF](%E7%B4%A0%E6%9D%90/pro/proled-display-scroll-sdr.gif) · [完整短片](%E7%B4%A0%E6%9D%90/pro/proled-display-scroll-sdr.mp4) |
| [同一主体从整体到细节](layout-motion.html#detail) | 从完整界面进入一个具体操作点 | 用 desktop 或 input 的全窗与局部构图，结合现有相机关键帧。 | [GIF](%E7%B4%A0%E6%9D%90/desktop/mac-mini-design-scroll.gif) · [完整短片](%E7%B4%A0%E6%9D%90/desktop/mac-mini-design-scroll.mp4) |
| [横向重点卡](layout-motion.html#cards) | 按顺序呈现几个证据或结果 | 保留当前卡片和口播的对应关系，横向排版按本篇实现。 | [GIF](%E7%B4%A0%E6%9D%90/portable/air-highlights-motion.gif) · [完整短片](%E7%B4%A0%E6%9D%90/portable/air-highlights-motion.mp4) |
