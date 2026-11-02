# 原生安卓验证环境

本目录为内容雷达的独立安卓适配器，已接入工作台环境设置、设备启停与有限采集。设备操作共用进程间锁；Mac 使用 fcntl，Windows 使用 msvcrt。Windows x64 的可执行路径与进程归属已适配，实际运行仍待 Windows 实机验证。

环境安装由 `packages/core/src/social-research/environment.ts` 管理，界面入口为「设置 → 内容雷达」。工具下载自 Google、Adoptium、Astral 和 PyPI；使用者确认 SDK 许可后安装，组件版本与校验值锁定后重试复用。新建两台独立 AVD 并显示窗口，系统与用户数据不随工作台分享包分发。12 GiB 为最低安装空间检查，Mac 新环境需要 APFS／Mac OS 扩展；已登记的旧设备映像可继续复用。

APK 通过 SDK build-tools 35 的 apksigner 验签与 aapt 包名核验后才安装，当前指纹来源是已核验的两平台官网 APK。出现官方签名轮换时随工作台代码审查更新，不开放任意信任证书。已有旧环境缺少校验工具时，已有采集不受影响；新的 APK 安装需要完整环境。

```bash
python3 tools/social-research-android/runtime.py status
python3 tools/social-research-android/runtime.py start
python3 tools/social-research-android/runtime.py launch
python3 tools/social-research-android/runtime.py capture
python3 tools/social-research-android/runtime.py stop
```

按平台选择已登记的独立设备：

```bash
python3 tools/social-research-android/runtime.py start --platform xhs
python3 tools/social-research-android/runtime.py status --platform xhs
python3 tools/social-research-android/runtime.py stop --platform xhs
```

本机运行根目录可提供 `platform-runtimes.json`，格式为 `{"version":1,"platforms":{"xhs":"相对运行目录"}}`。映射必须留在同一运行根内，缺目录或越界会报错；未登记的平台保留原默认配置。`collect-native` 自动使用同一映射，工作台后续可共用这个入口。独立运行配置可通过符号链接共用 SDK 和 Python，进程归属仍同时核验 SDK、设备名与端口。

`start` 只返回启动已发起，需以 `status` 返回 `ready` 确认开机。`stop` 只操作本工具记录且可核验归属的模拟器进程，不停止其他 ADB 服务或设备。截图仅保存到本机运行目录。

设备身份同时核对只读启动属性 `ro.boot.qemu.avd_name`、宿主 SDK 进程及设备端口；正常关机使用该设备的 ADB 关机命令，不依赖调用者 HOME 下的模拟器控制台认证文件。工作台为 Python 主进程及其子进程关闭字节码落盘，保持随包签名目录不产生运行缓存。

工作台的「启动设备」调用 `launch`：在同一个设备锁内完成开机、地区设置、无凭据 VPN 准备和独立出口验证。新建进程在失败或取消时由本次启动任务清理；复用已有设备时，失败保留该进程，并将网络验收标为未通过。`status` 中的网络通过表示当前进程上次启动验收结果，节点变化后的持续监控未实现。

已有外置设备先挂载原映像，再读取设备配置准备地区；初始化会开启研究手机 Wi-Fi，仍只识别指定的模拟器内置接入点。首次官方 VPN 安装允许等待 120 秒，再核对实际版本和 APK 身份。配置界面使用 uiautomator2 当前的 `operation_delay` 设置，等待点击后的页面切换。

两平台研究设备正常启动时统一使用简体中文、中国地区和 `Asia/Shanghai` 时区，启动参数为 `-change-language zh -change-country CN -timezone Asia/Shanghai`。已运行的设备调用 `start` 时继续复用现有进程，默认参数在下一次正常启动时生效，不清除用户数据。语言和地区参数会在冷启动后重启 Android 框架，启动验收需回读当前生效的语言、地区和时区，不能仅凭启动命令或配置内容判断成功。系统地区默认值不代表 SIM／运营商国家或网络出口 IP 已变为中国。

新启动记录中的 `requestedRegionalDefaults` 只表示已请求默认地区。记录与当前归属进程编号一致时，`status` 会等待 `am get-config` 的首选语言确认为中国简体中文、当前时区确认为 `Asia/Shanghai` 后才返回 `ready`，框架重启过渡期间返回 `starting`。没有该标记的旧进程继续沿用原就绪判定，不因此自动重启。

单台设备可在本机 `device.json` 中通过 `iccProfile` 指定当前运行目录内的相对 SIM 配置文件，正常启动时交给模拟器的 `-icc-profile` 参数。文件缺失或路径越界会停止启动；未配置的设备保持原模拟 SIM。中国系统地区与中国模拟 SIM 分别验证，公网出口单独核对，模拟 SIM 不提供真实运营商服务。

同一配置可通过 `ramdisk` 指定当前运行目录内的启动镜像，传给正式 `-ramdisk` 参数。单设备运营商配置使用原始启动镜像的相同字节副本，在其旁边保留 `data/misc/modem_simulator`，只调整这一副本的 `numeric_operator.xml`；共享 SDK 镜像保持原样。模拟器会从启动镜像所在目录复制模拟基带配置，机制见 [AOSP 模拟器源码](https://android.googlesource.com/platform/external/qemu/+/emu-master-dev/android-qemu2-glue/main.cpp)。修改后冷启动回读 `gsm.sim.operator.*` 和 `gsm.operator.*`，并实测应用访问；模拟运营商名称不代表实际公网线路。

单台设备可在独立 `runtime-env.json` 中配置已有可信代理的 `http_proxy`，重启后由模拟器加载；Android 内的系统代理单独设置并回读。两者均只作用于选定研究设备，保留原值以便恢复。实际出口使用手机内的 HTTPS 回显核验；写入配置、电脑代理可用或仅一次 IPv4 测试均不能证明手机出口已切换。此方式不是完整 VPN；模拟器代理不支持 UDP 转发，IPv6 和应用实际路径分别核验，参见 [Android 官方代理说明](https://developer.android.com/studio/run/emulator-networking-proxy)。

## 研究专用网络（macOS）

研究网络由电脑统一管理订阅，手机只保留无凭据连接模板。电脑的「研究专用」组动态接收当前订阅节点，本机 `127.0.0.1:17897` 入口强制使用该组。节点首次选择、订阅更换或出口变化后，分别读取研究手机与日常代理的实际公网出口，确认不同后再开展采集。节点名称或国家标签不能代替出口核验。

源码安装入口为新建 macOS 设备写入 `researchNetwork: true`，已有设备的显式选择保持。该设备正常启动时由 `sandbox-exec` 限制模拟器及其子进程，只允许连接本机研究端口及当前设备固定的模拟基带内部端口，并阻断宿主 DNS 服务与剪贴板服务。基带端口由模拟器端口加 20000 得到，启动前检查未被占用；基带其他控制端口不放行。旧的受保护启动记录会延续研究模式。`status` 结合受控启动记录，回读实际 PID 的默认外连及两个指定系统服务限制，这些是有限运行证据，不表示已枚举验证任意目的地址。保护核验失败返回 `isolation_unavailable`，仍可通过 `stop` 停止已核对归属的设备。

只限制模拟器进程，不修改电脑其他代理组、全局 DNS 或防火墙。模拟器启动时不继承代理环境变量，关闭需要额外宿主通信的 Wi-Fi packet streamer，并关闭摄像头、音频、被动 GPS、指标与崩溃上报。严格网络目前仅有 macOS 实测；Windows 不提供同等保护声明。已安装工作台只有在更新包含这些源码的安装包后才会使用新入口。

新手机初始化沿用以下顺序，由已授权的安卓控制接口操作，不向手机导入订阅：

1. 在受保护进程中安装已核验的官方 Clash Meta for Android，拒绝通知等非必要权限。设置 Android「始终开启 VPN」和「无 VPN 时阻断」，由框架状态回读确认。
2. 通过正常文件导入与保存流程激活下列模板，名称为「研究入口」。模板不含账号、密码、订阅地址或服务商节点名。旧 Android 系统代理需要移除，避免继续请求原端口。
3. 核对模拟器内置 `AndroidWifi`，连接虚拟接入点。此底层网络只通本机代理，Android 直连联网探测会失败并可能禁用自动重连，因此仅在该研究手机设置 `captive_portal_mode=0`，停止不适用的直连探测。该值与系统联网图标均不作为真实联网证据，机制见 [AOSP NetworkMonitor](https://android.googlesource.com/platform/packages/modules/NetworkStack/+/18ce8bc/src/com/android/server/connectivity/NetworkMonitor.java)。
4. 使用带本次随机标记的 HTTPS 回显，要求手机地址属于本轮实际测到的研究出口，并与该回显地址的两次日常出口样本无交集。共享节点首个地址不匹配时最多补测四次，任一请求失败仍报错。日常路径读取系统 HTTPS 代理与例外列表；关闭该代理时走正常默认路由，自动代理等无法准确复现的路径明确报错。这仅核验本轮已测样本，不证明完整出口池永不重合，也不覆盖所有日常账号的分流路径。工作台只有在完整验收后才显示就绪；裸 `status` 的 `ready` 仍只表示开机和地区就绪，网络结果单独保存。

`research_setup.py` 固定官方 APK 的版本、长度和 SHA-256，每次核对手机已安装 APK 的字节身份，再经正常文件导入与保存激活模板。只支持当前用户 0；框架需确认全用户范围、禁止绕过、始终 VPN、断线阻断及空绕过清单。手机不保存电脑订阅或节点凭据。无可信准备回执却出现同名配置时保留现场并报错。首次地区设置由宿主管理端完成，不向隔离中的模拟器开放宿主 ADB。

导入完成后保存绑定同一设备、APK 和模板的检查点；它只表示导入，不代表网络验收通过。系统设置在重启前等待保存、回读并同步，重启后再按实际框架状态验收。已有可信检查点且框架健康时复用连接，不重复打开 VPN 界面；此时当前配置名称未回读，回执明确标注，出口仍须重新实测。

```yaml
mixed-port: 0
allow-lan: false
mode: rule
log-level: warning
ipv6: false
proxies:
  - name: research-host
    type: socks5
    server: 10.0.2.2
    port: 17897
    udp: true
dns:
  enable: true
  enhanced-mode: fake-ip
  ipv6: false
  respect-rules: true
  proxy-server-nameserver:
    - "https://1.1.1.1/dns-query#research-host"
  nameserver:
    - "https://1.1.1.1/dns-query#research-host"
rules:
  - MATCH,research-host
```

共享节点可能更换出口，不能据此承诺完全无法关联。数据落盘加密依赖设备目录所在卷的实际加密状态，需要另行回读。新研究设备会从已登记 SDK 镜像复制独立基带配置，生成中国模拟 SIM，并由固定的内部端口恢复基带通信；共享 SDK 保持原字节。中国语言、地区、模拟运营商与公网出口分别核验，不将其表述为完整中国网络环境。

## 游客研究设备异常恢复

已确认不登录账号的研究设备，遇到异常登录页、空白页或游客内容无法加载时，先检查网络和普通关闭／返回入口，再依次清缓存、重开验证，清应用数据、重开验证；仍未恢复则关闭旧设备，使用同一可信安装包新建干净设备，设置中国地区、简体中文和上海时区。每步恢复后即停止重置，以实际笔记正文和评论阅读确认结果，再切换平台映射并继续原任务。证据保存在设备目录之外，旧设备按授权移入废纸篓。

清应用数据会移除登录态、设置和本地草稿。这一默认授权仅适用于已确认无账号、无待保留数据的游客研究设备；后续登录账号或存在草稿时，先核对保护范围。该顺序是操作者流程，当前脚本没有自动清数据、换设备或删除设备的功能；验证码和真实登录要求保留为访问限制。

已选定的单篇作品可使用 `open_note.py --runtime 运行根 --post-id 作品编号 --output 新证据目录` 查看。入口沿用设备锁，只发送一次标准 VIEW intent，最多等待 8 秒进入详情或明确阻塞界面，最多关闭一次已识别普通登录弹窗；不登录、互动或下载。报告的 `requestedPostId` 是请求编号，`visible` 仅表示读到详情界面，不证明页面实际作品编号、作者或图片一致。受限和失败返回退出码 2，原始截图与原因保留。此入口已接工作台发布核验，手机不可用时不退回比特浏览器。

默认配置位于 `~/Library/Application Support/social-research-android/`，可通过 `--runtime` 指定另一目录。SDK 工具、Java、独立 Python 与 uiautomator2 留在本机；系统镜像和设备数据的位置由当前设备配置决定。设备使用独立 ADB 端口 5038、模拟器端口 5560。执行完整启动使用该运行目录的 `python/bin/python`，其包含网络验证所需依赖。

外置 ExFAT 存储不支持模拟器所需的硬链接文件锁，因此该方案使用可增长 APFS 映像，本机目录作为挂载点。使用外置方案时保持外置盘连接；先停止设备、推出名为 SocialResearchAndroid 的磁盘映像，再通过系统正常推出外置盘。`stop` 不自动卸载映像；`start` 只在当前设备数据位于登记挂载点内时检查和挂载映像。启动发现挂载点含其他文件时会停止，不覆盖。本机副本无需挂载旧设备映像，但仍须核对 `image.sysdir.1` 的实际目标，SDK 目录下的系统镜像可能是指向外置盘的链接。

`device.json`、`runtime-env.json` 和 `native-storage.json` 是本机配置，不进入仓库；安装包和设备数据也不提交。后续工作台应通过安装检测与路径配置调用该入口，避免写死个人路径。Windows 安装、设备兼容、长期监控以及 App 登录与验证情况分别验收。

macOS 立即重启时，端口预检允许旧连接的 `TIME_WAIT`，仍拒绝活动监听。隔离启动器切换为模拟器前最多等待 5 秒，随后照常核验进程归属及隔离。启动失败应查看当前 `emulator.log`：已退出进程不代表其他程序占用了设备；磁盘空间不足会直接导致模拟器退出。

## 本机验证边界

2026 年 10 月 20 日，ARM64 Android 35、uiautomator2 3.7.0 与官方渠道下载的两个 App 已安装。抖音实际包名为 `com.ss.android.ugc.aweme.mobile`、版本 32.2.6，小红书为 `com.xingin.xhs`、版本 9.50.0；后续安装按实际包名检测，不假设所有渠道一致。

小红书游客可从主页打开笔记并读取评论，分享要求登录并不阻塞这条读取路径。抖音游客可打开详情、读取可见评论并展开部分回复；另一条长评论展开时要求登录。两平台均已从主页连续读取两条样本，完整翻页和长期稳定监控尚未实现。

## 主页逐条读取

Codex 桌面端沿用本节命令入口。启动使用 `launch`，它在同一设备租约内完成启动与研究出口验证；`start` 只启动进程，不能代替采集就绪检查。macOS 已有运行环境示例：

```bash
"$HOME/Library/Application Support/social-research-android/python/bin/python" tools/social-research-android/runtime.py launch --platform douyin
"$HOME/Library/Application Support/social-research-android/python/bin/python" tools/social-research-android/runtime.py status --platform douyin
```

确认返回 `state: ready`、`networkState: verified` 后执行采集。若 Codex 沙箱拒绝 `ps` 或设备端口访问，使用正常的工具权限提升执行同一受控入口；该错误是宿主执行权限问题，不据此重建手机或清应用数据。命令返回运行会话时查询同一会话结果；采集中的设备只由该任务串行操作。

```bash
node scripts/social-research.mjs collect-native xhs '<主页链接>' --output .tmp/social-research/native --limit 2
node scripts/social-research.mjs collect-native douyin '<主页链接>' --output .tmp/social-research/native --limit 2 --max-pages 2
node scripts/social-research.mjs compare-native '<前次observation.json>' '<本次observation.json>'
```

先启动设备并确认 `ready`。仅串行操作同一设备；每个视口读取 1–3 张卡片，`--max-pages` 默认 1、最多 3，表示有限滚动视口，不是服务端分页。详情、评论和一次可见回复展开分别保存截图、XML 与可见文字。遇登录、验证或主页卡片变化即停止受影响路径。页面顶部置顶内容也会计入首屏，不能将其当作最新作品。

主页读取与下载是不同入口。原生读取保存可见文字、评论样本和页面截图，不自动保存整篇原图或遍历整号下载。现有批量下载接收作品分享链接；裸抖音号、昵称或单独数字 ID 没有自动解析入口，完整主页地址中的平台标识与工作台自己的账号记录 ID 也须分别对待。

Android 15 的前台识别优先读取 `topResumedActivity`；旧版 adbutils 可能误选后台历史任务，使实际抖音主页被误报为其他应用。较旧 Android 未提供该字段时沿用 SDK 识别。

`observation.json` 使用统一采集外壳；`data.items[].screens` 保存分屏原文，`comments` 记录访问状态、到底提示与折叠情况。`commentSamples` 从已识别的界面结构提取作者、正文、时间标签和点赞展示值，保留证据文件；重复屏幕仅合并相同样本，不代表平台评论去重。图片正文、年份、父子回复关系和评论 ID 未知时保留未知，不能宣称完整评论。

抖音主页统一使用官方分享路径并保留与路径一致的 `sec_uid`，去掉设备跟踪参数；账号库保存与实际采集使用同一转换。通过官方「复制链接」取得作品链接，复制前写入本次随机标记；Android 限制后台读取剪贴板时，在同 App 搜索输入框粘贴读取，不提交搜索，清空输入并返回原详情。仅新复制的官方短链经公开跳转返回作品路径时标记 `official_copy_link`。复制或跳转失败时保持未核实身份，返回详情失败则停止。小红书仍不依赖分享按钮，无稳定编号的卡片不能用于跨次新增判断。

`compare-native` 只比较同来源、同主页、时间递增的两份记录；失败返回 `access_failed`，没有足够编号返回 `insufficient_identity`。新增编号表示首次出现在样本中，不等于作品刚发布；未采到旧编号不报告删除。该命令不建立调度、监控名单或发送通知。

2026 年 10 月 20 日，小红书两个样本均打开评论并看到到底提示；抖音两个样本均打开评论、展开回复并继续滚动，未读到评论底部。小红书视频分享页另取得一份 720×1280、约 39.36 秒的公开视频，实际下载及音视频完整解码通过；原生视频深链本次要求登录，未继续。常规采集只保存媒体地址，尚未接自动下载与转写。

当日晚间增量验证：抖音三个视口共打开 3 次内容，官方复制链接解析为 2 个不同作品编号，重复作品没有计成第三个；每次都取得评论样本。第三视口进入了首屏外的《四季》作品。当前卡片定位仍依赖冻结顺序与展示值，发现变化会停止，并不保证动态账号完整遍历。小红书重启后本次主页持续空白，设备公网连通；不将旧成功样本当作持续稳定性通过。

小红书后续恢复验证：旧设备在相同 App 版本下持续空白，启动方式、完整链接、Wi-Fi／移动网络与不继承代理的对照均未恢复。使用同一 APK 和 Android 镜像建立干净游客环境后，同一账号主页恢复，冷启动复测仍可读取；三屏连续打开 3 次内容，包含首屏外的《长征胜利万岁》，评论样本分别为 5、5、1 条。问题范围缩小到旧设备／应用状态或绑定的游客会话，未确认具体缓存字段，也未证明是平台封禁。旧环境保留，小红书映射到已验证的独立配置，抖音继续使用原配置。

首次进入内容可能出现游客登录引导，采集器报告 `login_required` 并停止；本次由操作者正常返回取消后继续，未登录账号。空白主页或缺少作者与评论入口的详情标为 `content_not_loaded`，不能算读取成功。视频页识别独立活动，不执行图文页的向上滑动；标题与作者未匹配原卡片时停止，以免平台自动切到其他视频。评论按钮支持本次实际出现的中文和英文显示。

重启后本机虚拟 Wi-Fi 曾缺少 IPv4 默认路由，公网 IP 和 DNS 均不可达；关闭该虚拟 Wi-Fi、使用已有虚拟移动网络后恢复。此项仅为本机实测处置，不修改宿主网络，也不作为所有环境的默认规则。排障时先检查虚拟设备网络，再判断 App 是否限制访问。

边界测试：

```bash
python3 -m unittest discover -s tools/social-research-android -p 'test_*.py'
```
