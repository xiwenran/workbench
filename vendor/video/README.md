# 视频渲染资源

三个上游均固定到 `upstream-lock.json` 中的提交，保留原许可证。工作台只执行固定适配脚本，项目清单作为数据读取

| 适配 | 实际复用 | 当前边界 |
| --- | --- | --- |
| Autopilot | 原生 B1 清单校验、分层绘制、关键帧与字幕 | 音乐和独立音效暂未接入，角色图片与分层素材需自行准备 |
| 手绘 | `stroke_assets.build_illustration` 的 draw-v2、部件笔画与填色时间图、真实线稿复杂度检查 | 接受已准备的图片与语义部件，不代替上游完整设计、美术指导及交付审查流程；不提供自动手写正文 |
| 原理 | Anatomy 的 `iso-kit.mjs` 投影、实体构件、深度与轮廓 | 声明式 box/cylinder 与 x/y/z 关键帧；不执行项目 JavaScript、网页或任意 SVG |

## 调用

```ts
await renderVideo({
  projectRoot,
  manifestPath,
  renderer: 'autopilot', // 也支持 handdraw、anatomy
  previewSeconds: 4,
  runtimeRoot, // 安装版资源根，源码运行可省略
}, abortSignal);
```

返回 MP4、封面、SRT、验证报告的绝对路径、真实时长与缓存命中标记。输出位于本视频项目的 `renders/<fingerprint>/<runId>/`，每次新渲染使用独立目录，中断文件保留，只有带完整报告且文件哈希一致的结果可复用

清单、旁白、图片和显式字体使用本项目内路径，真实路径越界或符号链接越界会被拒绝。内置 `@b1/` 图片仅用于 Autopilot，项目数据不会作为命令或代码执行

`runtimeRoot` 内需保留 `scripts/video/` 和 `vendor/video/` 的相对结构，并能解析固定版本 `@napi-rs/canvas@0.1.100`。FFmpeg、FFprobe 优先从该目录的 `bin/` 定位，其次读取系统程序目录；手绘另需 Python、Pillow、NumPy、SciPy、FontTools 和 Requests。程序缺失会明确报错，不自动安装或改用付费服务

默认 Noto Sans 字体不覆盖完整中文。中文制作需在视频项目内放入许可合适的中文字体并设置 `font`／`captionFont`，三类模板均需实际检查中文排字

## 三类清单

共用字段为 `version: 1`、偶数 `width/height`、整数 `fps`、`voice: {path, lead?, tail?}` 与已对齐 `captions: [{start,end,text}]`。字幕时间由上游配音或人工确认提供，本地适配不把平均分配称为准确对齐。旁白保持原语速

Autopilot 使用原生 `style: "B1"`，其 `shots/layers/keys` 格式见固定上游示例。手绘使用 `style: "HANDDRAW"`

```json
{
  "actions": [{
    "path": "inputs/object.png", "x": 180, "y": 55, "w": 220, "h": 220,
    "start": 0, "end": 6,
    "parts": [{"id": "object", "polygon": [[0,0],[1,0],[1,1],[0,1]]}]
  }],
  "hand": {"path": "inputs/hand.png", "nib": [20, 15]}
}
```

单个简单物体可用一个部件，人物和复杂物体应按实际结构拆分。部件划分与素材一致性由制作方确认，适配会执行上游线稿复杂度与可绘制时长检查，窗口不足时直接报错。`hand` 为可选的实际手部图片与笔尖锚点，省略时仍使用真实笔画时间图绘制。预览应包含完整绘制动作，动作跨越预览结束点时需延长预览

原理使用 `style: "ANATOMY"`

```json
{
  "shots": [{
    "start": 0, "end": 4,
    "title": "原理示意",
    "parts": [
      {"type":"box","x":-100,"y":-50,"z":0,"w":200,"d":100,"h":8,"label":"底座"},
      {"type":"cylinder","x":0,"y":0,"z":10,"radius":15,"h":40,
       "color":"#f2c96d","label":"运动部件","keys":[{"t":0,"z":10},{"t":2,"z":65},{"t":4,"z":10}]}
    ]
  }]
}
```

每帧按给定时间重新计算，支持稳定重现与导出，不依赖网页实时时钟。构件为简化示意，科学准确性、标签位置与镜头节奏仍需内容审查

## 已有验证与限制

本轮生成了 Autopilot 4 秒、原理 4 秒、手绘 8 秒工程短片，均有音频、字幕、FFprobe 和完整解码记录。素材与旁白来自公开上游或明确标注的测试图形，工程片不能作为业务样片验收。已检查封面与部分中间帧，未声称完成连续播放听音或用户质量验收

取消按本次独立子进程组处理，保留中断文件。Windows 使用所属进程树停止方式，尚未真机验证。手绘 Python 依赖、系统字体、FFmpeg 二进制和原生 Canvas 模块需要分别完成目标系统打包与实机检查

Autopilot 自带的原始 `render` 入口保留为来源代码，工作台仅调用其 `loadProject`／`painter`，编码与取消由工作台固定适配器管理。手绘只保留运行核心模块，不复制上游安装、配音、云调用及完整业务流程。`handwriting.py` 为上游绘制模块的静态依赖，本适配不调用其联网取字功能，未打包 Arphic 字形数据
