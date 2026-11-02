# 研究手机配置核对与无响应判断（2026-11-02）

结论：发现了具体的环境入口不一致，不能再把主环境的稳定性检查当成小红书专用环境已经稳定。当前仍不能只凭 ANR 弹窗断言根因一定是内存不足。

## 当前实际核对

配置与宿主资源采样于北京时间 21:58 保存；AVD 身份、实际渲染器及安装状态于 22:10 再次只读确认。下表描述核对时状态，不代表此后进程不会变化。

| 项目 | 主环境 | 小红书专用映射 |
| --- | --- | --- |
| AVD 名 | social-research-35 | social-research-xhs-cn-20261031 |
| 当前进程 | PID 13740 存活 | 记录 PID 43780 已退出 |
| ADB | 5038／emulator-5560，身份匹配 | 5038／emulator-5564，设备不存在 |
| CPU／RAM 配置 | 2 核／3072 MiB | 2 核／3072 MiB |
| GPU 配置 | host | swiftshader |
| 实际渲染器 | 已读到 Apple M4，OpenGL ES Translator／Metal | 旧设备未运行，当前无法实测 |
| 分辨率／密度 | 1080×2400／420 dpi | 1080×2400／420 dpi |
| 系统 | Android 35，ARM64 Google APIs | Android 35，ARM64 Google APIs |
| 小红书安装 | 主环境已经安装 | 此轮未启动旧设备检查 |

平台映射文件 `platform-runtimes.json` 的 xhs 仍指向 `diagnostics/xhs-cn-20261031/runtime`，主设备管理和小红书查询实际可能进入不同环境。配置、进程与渲染器为本轮只读结果，未修改任何值。完整机器路径保存在本机诊断 JSON，不复制进 Git 文档。

## 为什么这比盲目加内存更优先

此前稳定性专项改的是主环境：本机存储、host GPU、2 核和 3 GiB；小红书平台专用入口仍能选到另一套旧配置。统一入口前，继续给主环境加核或改 GPU，可能根本没有作用到小红书核验所用的环境。

Android 官方说明 host 使用宿主 GPU，SwiftShader 是软件渲染；硬件加速通常更快，但 Apple Silicon 上也可能有图形兼容问题，不能承诺换成 host 一定治好 ANR。[官方硬件加速说明](https://developer.android.com/studio/run/emulator-acceleration) 、[官方已知问题](https://developer.android.com/studio/run/emulator-troubleshooting) 。本轮实际读到的主环境渲染器是 Apple M4，不能把旧配置的 SwiftShader 说成当前主进程实际渲染器。

主机实测物理内存 16 GiB、10 逻辑 CPU。当前系统显示交换已用 9142.12M，memory_pressure 的 system-wide free 为 39%，磁盘可用约 22.2 GiB。历史另一次 3 秒采样记录交换已用 19553.56M、swap-in 有增加，说明此前确有换页压力，但旧采样不能证明现在同样缺内存；当前单次快照也不能定位 ANR 因果。不要据此直接把虚拟机 RAM 加到很大。

## 本次无响应的证据与仍缺的证据

真实截图和 XML 有系统包 android 的「小红书没有响应」，并有 `android:id/aerr_close`、`android:id/aerr_wait` 控件，足以确认 App 系统无响应。它不是发布失败的证据，也没有直接证明是账号风控。

现有证据缺 ANR 当时主线程栈、同一时刻的虚拟机资源与宿主内存采样、旧小红书实例运行时的实际 GLES 回读。因此只能把旧映射、软件渲染配置、高分辨率及历史宿主压力列为排查线索，不能宣称根因已经坐实。当前主实例 lastanr 的筛选读取没有返回相应记录，不拿它覆盖旧截图里的无响应事实。

## 最小处理顺序（方案，尚未执行）

1. 先核对并统一小红书的实际运行入口。主环境已安装小红书，可优先评估复用已验证环境；保留旧设备数据和配置，明确哪些入口读取平台映射、哪些入口使用主根目录。验收看两边解析出的真实 AVD、串号、进程及 GPU 一致，不只看配置文件写对。
2. 在确认同一实例后，先用现有 2 核、3 GiB、host GPU 做固定样本：冷启动、搜索、主页、详情、评论和再次打开，每一步保存实际时间及 ANR／崩溃信息。一次成功不作长期稳定结论。
3. 仍复现时先拿 ANR 主线程与资源证据，再做单变量对照。宿主资源有余量才比较 3 GiB／4 GiB；CPU 不先重走「直接改 4 核」路线，因为旧专项已有未解决记录。高分辨率可另做 720×1600 对照，但这会改变截图比例下的文字大小与自动操作坐标，需要重采样本。
4. 不同时启动两台环境来比较，避免额外争用污染结果。保留已有研究代理与断线阻断，不清数据、不复制个人登录态、不重新建设网络方案。

执行上列方案会涉及运行映射、AVD 配置及可能的停机重启，需按具体文件和动作另行明确批准。本轮仅核对，没有修改映射、GPU、CPU、内存或设备状态。

## 证据

- 当前配置与宿主采样：`.tmp/publishing-reliability-20261102/phone-config-snapshot.json`。
- 实际 AVD／GPU 与旧设备缺失：同目录 `phone-routing-confirmation.json`。
- 系统无响应截图与 XML：同目录 `mobile/note-OkLvuD/`，精确 XML 回放 `anr-replay.json`。
- 历史换页样本：`.tmp/voice-reference-20261102/host-memory-pressure.json`。主环境的稳定性历史见 Roadmap「采集监控-20261020」，不外推到小红书专用实例。
