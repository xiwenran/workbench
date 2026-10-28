# 百度网盘官方 MCP 的 Codex 连接入口

将 Codex 的 STDIO 请求转接到百度官方 SSE 服务 `https://mcp-pan.baidu.com/sse`。百度账号在官方页面授权；连接器只使用本机配置的访问凭据，不创建登录网页、不读取 bdpan 配置、不保存凭据。

## 安装

使用 Python 3.10 以上，在本目录创建独立虚拟环境并安装 `requirements.txt`。已有 SOCKS 代理的电脑也安装对应的 httpx 可选依赖。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Windows 使用 `.venv\Scripts\python.exe` 作为 Python 路径。

## 在 Codex 中填写

个人使用优先按[百度官方个人 MCP 指南](https://pan.baidu.com/union/doc/mcp-server/操作指南/在-agent-中自定义使用/)获取授权，无须创建自己的开放平台应用。使用指南中的[官方授权链接](https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&client_id=QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF&redirect_uri=oob&scope=basic,netdisk&qrcode=1)；凭据仅填在本机。该路径已有一条目录真实分享及飞书回读成功，不代表其他账号或未来权限始终可用。

设置 → MCP 服务器 → 添加服务器：

| 项目 | 填写内容 |
|---|---|
| 名称 | `baidu-netdisk-direct` |
| 类型 | `STDIO` |
| 命令 | 本目录虚拟环境内 Python 的完整路径 |
| 参数 | 本目录 `server.py` 的完整路径，单独作为一个参数 |
| 环境变量名称 | `BAIDU_NETDISK_ACCESS_TOKEN` |
| 环境变量值 | 在本机填写该应用的访问凭据；也可填百度官方授权成功后的完整返回网址 |

环境变量值仅由用户在本机配置，不写入本仓库、分享包或聊天。保存后重启该 MCP 服务器。先通过 `user_info`、`file_list` 或 `file_keyword_search` 只读核验账号和目标目录；是否具备分享权限另行实测，不以应用已上线或工具清单出现代替验证。

## 能力与边界

工具参数结构从百度实时读取，数组保持数组；目录编码按百度工具说明处理，避免重复编码。只开放账号、文件列表、元数据、关键词搜索、容量和创建分享，不代理删除、移动或上传。

创建分享默认 `period=0`、提取码6666；`0` 沿用本流程永久分享约定，真实接口已返回0，Tools文档未解释其含义；展示永久有效前核对分享页面。明确参数原样传递，不自动降级。调用失败不自动重试，尤其分享结果未知时先核对既有登记。完整分享 URL 和实际提取码应由商品流程分别登记飞书；此连接入口不修改商品、飞书或上架状态。

访问凭据由当前进程使用，异常不输出含凭据的原始 URL。该连接器不负责刷新凭据；过期后需在本机更新 MCP 环境变量。Windows 分支尚未实机验证。

依据：[百度官方 MCP](https://github.com/baidu-netdisk/mcp)、[Codex MCP 配置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。
