# 原生安卓验证环境

本目录保留独立安卓设备的轻量管理入口，供后续工作台接入复用。当前用于串行本机验证，尚未加入多进程启动协调、接入桌面界面或制成跨平台安装包。

```bash
python3 tools/social-research-android/runtime.py status
python3 tools/social-research-android/runtime.py start
python3 tools/social-research-android/runtime.py capture
python3 tools/social-research-android/runtime.py stop
```

`start` 只返回启动已发起，需以 `status` 返回 `ready` 确认开机。`stop` 只操作本工具记录且可核验归属的模拟器进程，不停止其他 ADB 服务或设备。截图仅保存到本机运行目录。

默认配置位于 `~/Library/Application Support/social-research-android/`，可通过 `--runtime` 指定另一目录。SDK、Java、独立 Python 与 uiautomator2 留在本机；镜像和设备数据放在已选外置目录。设备使用独立 ADB 端口 5038、模拟器端口 5560。

ExFAT 不支持模拟器所需的硬链接文件锁，因此设备数据使用外置盘上的可增长 APFS 映像，本机目录仅作为挂载点。运行时保持外置盘连接；先停止设备、推出名为 SocialResearchAndroid 的磁盘映像，再通过系统正常推出外置盘。`stop` 不自动卸载映像，`start` 会在需要时重新挂载。启动发现挂载点含其他文件时会停止，不覆盖。

`device.json`、`runtime-env.json` 和 `native-storage.json` 是本机配置，不进入仓库；安装包和设备数据也不提交。后续工作台应通过安装检测与路径配置调用该入口，避免写死个人路径。Windows 安装、设备兼容、长期监控以及 App 登录与验证情况分别验收。

## 本机验证边界

2026 年 10 月 20 日，ARM64 Android 35、uiautomator2 3.7.0 与官方渠道下载的两个 App 已安装。抖音实际包名为 `com.ss.android.ugc.aweme.mobile`、版本 32.2.6，小红书为 `com.xingin.xhs`、版本 9.50.0；后续安装按实际包名检测，不假设所有渠道一致。

小红书游客可从主页打开笔记并读取评论，分享要求登录并不阻塞这条读取路径。抖音游客可打开详情、读取可见评论并展开部分回复；另一条长评论展开时要求登录。两平台均已从主页连续读取两条样本，完整翻页和长期稳定监控尚未实现。

## 主页逐条读取

```bash
node scripts/social-research.mjs collect-native xhs '<主页链接>' --output .tmp/social-research/native --limit 2
node scripts/social-research.mjs collect-native douyin '<主页链接>' --output .tmp/social-research/native --limit 2 --max-pages 2
node scripts/social-research.mjs compare-native '<前次observation.json>' '<本次observation.json>'
```

先启动设备并确认 `ready`。仅串行操作同一设备；每个视口读取 1–3 张卡片，`--max-pages` 默认 1、最多 3，表示有限滚动视口，不是服务端分页。详情、评论和一次可见回复展开分别保存截图、XML 与可见文字。遇登录、验证或主页卡片变化即停止受影响路径。页面顶部置顶内容也会计入首屏，不能将其当作最新作品。

`observation.json` 使用统一采集外壳；`data.items[].screens` 保存分屏原文，`comments` 记录访问状态、到底提示与折叠情况。`commentSamples` 从已识别的界面结构提取作者、正文、时间标签和点赞展示值，保留证据文件；重复屏幕仅合并相同样本，不代表平台评论去重。图片正文、年份、父子回复关系和评论 ID 未知时保留未知，不能宣称完整评论。

抖音尝试通过官方「复制链接」取得稳定编号，仅当剪贴板值发生变化且公开跳转返回作品路径时标记 `official_copy_link`。复制或跳转失败时仍保留已读详情和未核实身份。小红书仍不依赖分享按钮，无稳定编号的卡片不能用于跨次新增判断。

`compare-native` 只比较同来源、同主页、时间递增的两份记录；失败返回 `access_failed`，没有足够编号返回 `insufficient_identity`。新增编号表示首次出现在样本中，不等于作品刚发布；未采到旧编号不报告删除。该命令不建立调度、监控名单或发送通知。

2026 年 10 月 20 日，小红书两个样本均打开评论并看到到底提示；抖音两个样本均打开评论、展开回复并继续滚动，未读到评论底部。小红书视频分享页另取得一份 720×1280、约 39.36 秒的公开视频，实际下载及音视频完整解码通过；原生视频深链本次要求登录，未继续。常规采集只保存媒体地址，尚未接自动下载与转写。

当日晚间增量验证：抖音三个视口共打开 3 次内容，官方复制链接解析为 2 个不同作品编号，重复作品没有计成第三个；每次都取得评论样本。第三视口进入了首屏外的《四季》作品。当前卡片定位仍依赖冻结顺序与展示值，发现变化会停止，并不保证动态账号完整遍历。小红书重启后本次主页持续空白，设备公网连通；不将旧成功样本当作持续稳定性通过。

重启后本机虚拟 Wi-Fi 曾缺少 IPv4 默认路由，公网 IP 和 DNS 均不可达；关闭该虚拟 Wi-Fi、使用已有虚拟移动网络后恢复。此项仅为本机实测处置，不修改宿主网络，也不作为所有环境的默认规则。排障时先检查虚拟设备网络，再判断 App 是否限制访问。

边界测试：

```bash
python3 -m unittest discover -s tools/social-research-android -p 'test_*.py'
```
