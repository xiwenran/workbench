# 归档清单 2026-10（工作台保护构建产物）

归档位置：外置盘「西里」的 xhsbj-archive/2026-10/
归档时间：2026-10-20
归档方式：rsync 保属性复制，源目录保持原状待删。

## 校验

- 23 项逐文件比对，差异 0。
- 抽样 tuyan-zhifa-original-ui-20261019/dist 下的 455 MB 安装包，SHA-256 为
  ca3f14af9a4eace1300e790a46d6afb38f3faebf296e40681697652e25adfc3c，
  与 roadmap 中该 run 的提交依据记录一致。
- 外置盘归档后占用 16 GB，盘内剩余 70 GB。

## 已归档的 run

phase1-87c40b2-20261015、phase1-d83e237-20261015、ratio-density-d085a89-20261016、
templates-078bca5-20261016、tuyan-backup-repair-20261019、
tuyan-backup-repair-20261019-final、tuyan-cloud-publisher-20261019-final、
tuyan-integrated-20261017-release、tuyan-integrated-20261018-update、
tuyan-sidebar-20261019、tuyan-zhifa-original-ui-20261019、
visual-sidebar-46d436a-20261017，以及 codex-ui-85a5162-20261015、
install-a562e84-20261015、menu-e9a2c4b-20261015、original-e16ba44-20261015、
ui-deepseek-1549586-20261015、ui-deepseek-fed0fe4-20261015、visual-1381c0b-20261016
等 run 的 evidence。

每个 run 归档其 dist、backup 与 evidence 三类子目录中实际有内容的部分。

## 本机保留

- 各 run 的 evidence：回执与构建日志，roadmap 引用其路径，合计 6.4 MB。
- tuyan-integrated-20261018-update 的 runtime-resources/rongjing：每次保护打包的
  融景资源输入，移走则打包中断。
- rongjing-ui-unify-20261019：当前安装版 v1.1.0 (477c4bb) 的提交依据与回滚备份，
  整个 run 不归档。

## 未归档（直接删除）

- 各 run 的 work 与 stage：work/source 是 git 内容的副本并带一份克隆的 node_modules，
  stage 是构建中间层，两者都可由 evidence/build.log 所记 commit 重新构建。
- 除上述必留者外各 run 的 runtime-resources：打包时由 --rongjing-worker-root 重新复制生成。

## 恢复方式

从外置盘把对应 run 的 dist 复制回 .tmp/protection/<run>/ 即可运行该版本的安装包。
需要重新构建时，按该 run 的 evidence/build.log 首行所记的完整参数与 commit 重跑
build:desktop:protected 与 package:desktop:protected，并带上 ELECTRON_MIRROR 环境变量。
