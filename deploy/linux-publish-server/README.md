# 工作台 Linux 无头发布服务部署说明

> 适用架构：Linux ARM64 / x86_64（甲骨文 2 核 12G 免费实例）
> 安全原则：仅监听 `127.0.0.1:18769`、独立受限用户 `workbench-pub`（`0700` + `UMask=0077`）、时区锁定 `Asia/Shanghai`、全走 SSH 本地端口转发。

## 1. Phase 0 只读体检

在甲骨文服务器执行只读体检，确认系统、工具链与国内接口连通性：

```bash
bash deploy/linux-publish-server/phase0-doctor.sh
```

## 2. 编译无头二进制（零 Tauri / GTK / Node 24 依赖）

在甲骨文克隆本仓库并切到目标分支后编译：

```bash
cargo build --release --manifest-path apps/desktop-rust/Cargo.toml \
  --no-default-features --features publish-server --bin workbench-publish-server
```

前端静态产物可直接从本机同步最新 `web/dist` 到服务器 `/opt/workbench-publish/web-dist`（无需在服务器跑前端打包）。

## 3. 创建隔离用户、时区与 systemd 服务

```bash
sudo timedatectl set-timezone Asia/Shanghai
sudo useradd --system --home-dir /var/lib/workbench-publish --shell /usr/sbin/nologin workbench-pub
sudo install -d -m 0700 -o workbench-pub -g workbench-pub /var/lib/workbench-publish
sudo install -m 0755 apps/desktop-rust/target/release/workbench-publish-server /usr/local/bin/workbench-publish-server
sudo install -m 0644 deploy/linux-publish-server/workbench-publish.service /etc/systemd/system/workbench-publish.service

# 启动前体检（校验 curl / ffmpeg / ffprobe / 账号账本目录，失败即停）
sudo -H -u workbench-pub TZ=Asia/Shanghai /usr/local/bin/workbench-publish-server \
  --doctor --data-dir /var/lib/workbench-publish --web-dist /opt/workbench-publish/web-dist

sudo systemctl daemon-reload
sudo systemctl enable --now workbench-publish
ss -tlnp | grep 18769
```

## 4. 通过 SSH 隧道打开网页并完成首次配置

1. 本机 Mac 开启本地端口转发（仅转回环端口）：
   ```bash
   ssh -N -L 18769:127.0.0.1:18769 <甲骨文SSH别名>
   ```
2. 在甲骨文签发一次性浏览器登录链接（5 分钟有效、单次使用、不写日志）：
   ```bash
   sudo -u workbench-pub /usr/local/bin/workbench-publish-server \
     --issue-launch-url --data-dir /var/lib/workbench-publish
   ```
3. 将输出的 `http://127.0.0.1:18769/#workbench-launch=...` 粘贴到本机浏览器打开。
4. 在发布设置页录入飞书 `appId / appSecret / tableId` 与蚁小二 `teamId / apiKey`（**`clientId` 保持留空**以走云发布），拉取蚁小二账号并完成「账号授权与映射」。此时**保持「发布主机」为关闭状态**。

## 5. 防双机重发切主与 1 分钟回滚

1. 在本机 Mac 工作台「发布设置」关闭「发布主机」，确认本机队列 `Running / Following / Review` 全部清零且状态已回写飞书。
2. 在飞书表准备 **1 条真实测试笔记**，于甲骨文网页端实测完成单条云发布并确认回执与飞书「已发布」回写。
3. 验证通过后，在甲骨文网页端开启「发布主机」与自动排期。
4. **回滚命令**：
   ```bash
   sudo systemctl stop workbench-publish
   ```
   确认无在途提交后，回本机 Mac 重新打开「发布主机」开关即可恢复。
