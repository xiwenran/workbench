#!/bin/bash
# pre-push 脱敏检查
# 扫描即将推送的所有 commit patch，检查是否含敏感内容
# 用法：在 settings.json 的 hooks 中注册，或手动执行

set -euo pipefail

SENSITIVE_FOUND=0
ZERO_SHA="0000000000000000000000000000000000000000"

# 排除"自身含敏感模式字符串"的扫描器脚本（其密钥/路径探测正则会被自己误报）
EXCLUDE_PATHS=(
  ":(exclude)scripts/pre-push-sanitize.sh"
  ":(exclude)scripts/codex/pretool-git-push-sanitize.sh"
  ":(exclude)scripts/review_input_summary.py"
  # skill 入口 hook 含家目录路径探测正则（历史 commit 846da5a 补丁中有 /Users/ 形字面量，
  # 不含真实用户名；现版已改运行时取值）。2026-07-04 用户批准加入排除。
  ":(exclude)scripts/shared/pretool-skill-entry-check.sh"
  # 生图桥单测用固定假密钥断言（"Bearer test-key"，非真实凭证；commit a2c8526 起）。
  # 2026-08-14 用户批准加入排除。
  ":(exclude)tests/test_codex_image_gen.py"
  # Grok 接入验收页曾写脱敏探针样本 sk-abc...；正文已改为 sk-fake。历史 patch 仍含旧字面量。
  ":(exclude)docs/grok-end-evidence.md"
  # teacher 仓 8ccbaf87 历史补丁含本机绝对路径字面量，682c4c56 已移除、净内容干净；
  # 扫描按完整 patch 历史逐 commit 扫，后补 commit 消不掉中间命中（同 846da5a 先例）。
  # 2026-08-14 用户批准加入排除。
  ":(exclude)codex-skills/teacher-pdf-to-editable-ppt/SKILL.md"
  ":(exclude)codex-skills/teacher-pdf-to-editable-ppt/scripts/pdf_to_editable_ppt.py"
  # IP 仓 58e854b 历史补丁含本机绝对路径字面量（引用来源目录的说明行，非凭证），
  # 87a4442 已改为波浪号写法、净内容干净；逐 commit 扫描消不掉中间命中（同上先例）。
  # 2026-09-03 用户批准加入排除。
  ":(exclude)AI原创知识库初稿/_素材/冷眼审查回执.md"
  ":(exclude)AI原创知识库初稿/_素材/案例卡片-A-复盘与Top8.md"
  ":(exclude)AI原创知识库初稿/_素材/案例卡片-D-上下文与接续.md"
  # teacher 仓 2026-10-20：roadmap 一条交付目录写了本机绝对路径，54a8bb3b 已改为
  # 波浪号写法、净内容干净；逐 commit 扫描消不掉中间命中（同 8ccbaf87 先例）。
  # 代价：roadmap.md 是最常写路径的文档，排除后其真实路径不再被本脚本拦，
  # 依赖写入时自觉用 ~/。2026-10-20 用户批准加入排除。
  ":(exclude)docs/roadmap.md"
  # teacher 仓跨平台笔记套件：按 /Users/ 与盘符前缀做路径归一，正则字面量与
  # 断言必须含该串才能工作，非凭证也非本机路径。2026-10-20 用户批准加入排除。
  ":(exclude)scripts/build_windows_note_kit.py"
  ":(exclude)tests/test_windows_note_kit.py"
)

# 获取即将推送的完整 patch history（不只是净 diff）。
# 净 diff 会漏掉"中间 commit 写入、后续 commit 删除"的泄密情形。
# 使用 git log --patch 扫描每个 commit 引入的变更，确保完整覆盖。
#
# Git pre-push hook 会通过 stdin 传入：<local_ref> <local_sha> <remote_ref> <remote_sha>
# 手动执行或 Codex Hook 调用时没有 stdin，回退到 upstream/main 的 merge-base。
collect_push_diff() {
  local stdin_data line local_ref local_sha remote_ref remote_sha base

  # 问题 B 修复：终端手动执行时 stdin 是 tty，直接等 EOF 会卡住。
  # 检测到 tty 时不读 stdin，直接走手动分支。
  if [ -t 0 ]; then
    stdin_data=""
  else
    stdin_data=$(cat)
  fi

  if [ -n "$stdin_data" ]; then
    while read -r local_ref local_sha remote_ref remote_sha; do
      [ -n "${local_sha:-}" ] || continue
      [ "$local_sha" = "$ZERO_SHA" ] && continue  # 删除分支，跳过

      if [ -n "${remote_sha:-}" ] && [ "$remote_sha" != "$ZERO_SHA" ]; then
        # 已有远端基线：扫 remote_sha 到 local_sha 之间的所有 commit patch。
        # 问题 A 修复：用 git log --patch 而非 git diff，确保中间 commit 不漏扫。
        git log --format= --diff-filter=ACMR -p "$remote_sha..$local_sha" -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true
        continue
      fi

      # 新分支（remote_sha 为零或为空）：找 merge-base 作为扫描起点
      base=$(git merge-base "$local_sha" origin/HEAD 2>/dev/null \
        || git merge-base "$local_sha" origin/main 2>/dev/null \
        || git merge-base "$local_sha" origin/master 2>/dev/null \
        || true)

      if [ -n "$base" ]; then
        git log --format= --diff-filter=ACMR -p "$base..$local_sha" -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true
      else
        # 极端情况：找不到任何远端基线，扫本地分支全部 commit patch
        git log --format= --diff-filter=ACMR -p "$local_sha" -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true
      fi
    done <<< "$stdin_data"
    return
  fi

  # 手动调用分支：尝试 upstream，再 merge-base，最后回退到最近一个 commit
  local diff_output
  diff_output=$(git log --format= --diff-filter=ACMR -p @{upstream}..HEAD -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true)
  if [ -n "$diff_output" ]; then
    printf '%s\n' "$diff_output"
    return
  fi

  base=$(git merge-base HEAD origin/HEAD 2>/dev/null \
    || git merge-base HEAD origin/main 2>/dev/null \
    || git merge-base HEAD origin/master 2>/dev/null \
    || true)

  if [ -n "$base" ]; then
    git log --format= --diff-filter=ACMR -p "$base..HEAD" -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true
  else
    git log --format= --diff-filter=ACMR -p HEAD~1..HEAD -- . "${EXCLUDE_PATHS[@]}" 2>/dev/null || true
  fi
}

DIFF=$(collect_push_diff)

if [ -z "$DIFF" ]; then
  exit 0
fi

# 只检查 patch 中实际新增的内容行。
# git log --patch 仍逐 commit 扫描历史，能抓到“先写入、后删除”的敏感新增；
# 过滤删除行和上下文行，避免修复旧示例路径时被已删除内容误报。
# 两条已核对的图言安全测试负例：只匹配路径与完整新增行摘要。
# 其他内容仍逐提交扫描，不排除整份测试文件。
ADDED_DIFF=$(printf '%s\n' "$DIFF" | python3 -c '
import hashlib, sys
approved = {
    "8d4799151c2d44637ff9ba55a49edf998b04cf04bb96f6aa490d9fc7ae3f1fc6",
    "fc27f63bfb9807b5ec682670b76d67dd82a8fe18f0e1bb4862a7e0eb9b7ef9dc",
}
filename = None
in_hunk = False
for raw in sys.stdin:
    line = raw.rstrip("\n")
    if line.startswith("diff --git "):
        filename = None
        in_hunk = False
    elif line.startswith("@@ "):
        in_hunk = True
    elif not in_hunk and line.startswith("+++ b/"):
        filename = line[6:]
    elif not in_hunk and line.startswith("+++ "):
        filename = None
    elif in_hunk and line.startswith("+"):
        if filename == "packages/core/src/integration-settings.test.ts" and hashlib.sha256(line.encode()).hexdigest() in approved:
            continue
        print(line)
')

if [ -z "$ADDED_DIFF" ]; then
  exit 0
fi

# ── 问题 C：扩展敏感内容扫描规则 ────────────────────────────────────────────

# 1. 绝对路径：匹配任意用户名（而不只是 $USERNAME），防止多用户环境漏扫
check_absolute_paths() {
  local path_diff
  # 仅识别知发已核对的固定负例：文件名和整条新增行 SHA256 必须同时匹配。
  # 使用完整 patch 保留文件归属；其他内容仍逐 commit 扫描，其他凭据检查不变。
  path_diff=$(printf '%s\n' "$DIFF" | python3 -c '
import hashlib, sys
filename = None
approved = "c4a483deffa1709a108e52085fbab948d78661cd515cec7d0328bb499f6860bd"
for raw in sys.stdin:
    line = raw.rstrip("\n")
    if line.startswith("diff --git "):
        filename = None
    elif line.startswith("+++ b/"):
        filename = line[6:]
    elif line.startswith("+++ "):
        filename = None
    elif line.startswith("+"):
        if filename == "tests/linux-distribute.test.js" and hashlib.sha256(line.encode()).hexdigest() == approved:
            continue
        print(line)
')
  if echo "$path_diff" | grep -nE '/Users/[^/]+/' > /dev/null 2>&1; then
    echo "⚠️  发现绝对路径 /Users/<用户名>/，应替换为 ~/"
    echo "$path_diff" | grep -nE '/Users/[^/]+/' | head -5
    SENSITIVE_FOUND=1
  fi
}

# 2. API Token：覆盖 OpenAI sk-*、Anthropic sk-ant-*、sk-proj-* 及 Bearer Token
# 窄豁免：测试代码里故意构造的假 token（含 sk-fake / not-a-real 字样）不算泄漏，
# 用于防泄漏断言的固定样本（如 tests/test_echo_bridge_desktop_intake.py）。
# 真实密钥不会包含这些字样，误漏风险可忽略。2026-07-21 用户批准加入。
check_api_tokens() {
  local pattern='((^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9])sk-ant-api[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9])sk-proj-[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9._-]+|"token":[[:space:]]*"[^"]{10,}")'
  local hits
  hits=$(echo "$ADDED_DIFF" | grep -nE "$pattern" | grep -viE 'sk-fake|not-a-real' || true)
  if [ -n "$hits" ]; then
    echo "⚠️  发现疑似 API Token / Bearer Token"
    echo "$hits" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 3. GitHub / Slack Token
check_platform_tokens() {
  local pattern='(ghp_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]+)'
  if echo "$ADDED_DIFF" | grep -nE "$pattern" > /dev/null 2>&1; then
    echo "⚠️  发现 GitHub Personal Access Token 或 Slack Token"
    echo "$ADDED_DIFF" | grep -nE "$pattern" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 4. 飞书 / 微信 AppID
check_app_ids() {
  local pattern='(cli_[a-zA-Z0-9]{10,}|wx[a-z0-9]{16,})'
  local hits="" remaining="$ADDED_DIFF" match before after before_char after_char
  # 微信官方 Skill 用 cli_unavailable 表示 CLI 不可用；只豁免这个完整 token。
  # 逐个检查原文边界，避免前后缀被截成该错误码，也不豁免同行其他 AppID。
  while [[ "$remaining" =~ $pattern ]]; do
    match="${BASH_REMATCH[0]}"
    before="${remaining%%"$match"*}"
    after="${remaining#*"$match"}"
    before_char="${before: -1}"
    after_char="${after:0:1}"
    if [ "$match" != "cli_unavailable" ] \
      || [[ "$before_char" =~ [a-zA-Z0-9_] ]] \
      || [[ "$after_char" =~ [a-zA-Z0-9_] ]]; then
      hits+="$match"$'\n'
    fi
    remaining="$after"
  done
  if [ -n "$hits" ]; then
    echo "⚠️  发现飞书/微信 AppID/Secret"
    echo "$hits" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 5. 数据库连接串含密码
check_db_urls() {
  local pattern='(mongodb|postgres|mysql)://[^:]+:[^@]+@'
  if echo "$ADDED_DIFF" | grep -nE "$pattern" > /dev/null 2>&1; then
    echo "⚠️  发现数据库连接串含密码"
    echo "$ADDED_DIFF" | grep -nE "$pattern" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 6. 邮箱地址（排除常见示例邮箱）
check_emails() {
  local hits
  # 用户名部分必须以字母/数字开头：避免 diff 行首 "+" 与 Python 装饰器（+@contextlib.xxx）被误认为邮箱
  hits=$(echo "$ADDED_DIFF" | grep -nE '[a-zA-Z0-9][a-zA-Z0-9._%+-]*@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}' \
    | grep -vE '(example\.com|your@email|user@domain|noreply@|@anthropic\.com|\.invalid)' || true)
  if [ -n "$hits" ]; then
    echo "⚠️  发现疑似真实邮箱地址，请确认是否应脱敏"
    echo "$hits" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 7. 环境变量赋值含明文密钥
check_env_secrets() {
  local pattern='(OPENAI_API_KEY|ANTHROPIC_API_KEY|api_key|API_KEY|secret_key|SECRET_KEY)[[:space:]]*[=:][[:space:]]*["\x27]?[A-Za-z0-9_-]{10,}'
  if echo "$ADDED_DIFF" | grep -nE "$pattern" > /dev/null 2>&1; then
    echo "⚠️  发现疑似明文 API Key / Secret Key 赋值"
    echo "$ADDED_DIFF" | grep -nE "$pattern" | head -5
    SENSITIVE_FOUND=1
  fi
}

# 依次运行所有检查
check_absolute_paths
check_api_tokens
check_platform_tokens
check_app_ids
check_db_urls
check_emails
check_env_secrets

if [ "$SENSITIVE_FOUND" -eq 1 ]; then
  echo ""
  echo "❌ 脱敏检查未通过，请修复后再推送"
  exit 1
else
  echo "✅ 脱敏检查通过"
  exit 0
fi
