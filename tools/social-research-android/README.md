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

小红书游客模式可以打开指定账号及一条笔记详情，点击分享后要求登录，未取得分享链接。抖音游客模式实际打开指定账号及一条图文，显示发布时间并完成复制链接，复制结果的作品 ID 与打开对象一致。这些只是单次原生路径验证，不代表完整翻页、批量采集或长期稳定监控已实现。

重启后本机虚拟 Wi-Fi 曾缺少 IPv4 默认路由，公网 IP 和 DNS 均不可达；关闭该虚拟 Wi-Fi、使用已有虚拟移动网络后恢复。此项仅为本机实测处置，不修改宿主网络，也不作为所有环境的默认规则。排障时先检查虚拟设备网络，再判断 App 是否限制访问。

边界测试：

```bash
python3 -m unittest discover -s tools/social-research-android -p 'test_*.py'
```
