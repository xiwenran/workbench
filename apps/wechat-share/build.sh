#!/bin/bash
set -euo pipefail
wechat_source_dir="$(cd "$(dirname "$0")" && pwd)"
wechat_variant="${1:-codex}"
wechat_bundle_id="${2:-com.xili.contentworkbench}"
case "$wechat_bundle_id" in com.xili.contentworkbench|com.xili.contentworkbench.candidate|com.xili.contentworkbench.development) ;; *) echo '工作台安装身份无效' >&2; exit 1 ;; esac
if [[ "$wechat_variant" != codex && "$wechat_variant" != workbench ]]; then
    echo '构建目标仅支持 codex 或 workbench' >&2; exit 1
fi
wechat_repo_dir="$(cd "$wechat_source_dir/../.." && pwd)"
wechat_build_root="${3:-$wechat_repo_dir/.tmp}"
mkdir -p "$wechat_build_root"
wechat_build_dir="$(mktemp -d "$wechat_build_root/wechat-share-build.XXXXXX")"
wechat_app="$wechat_build_dir/WechatChatImport.app"
wechat_extension="$wechat_app/Contents/PlugIns/WechatChatShare.appex"
wechat_module_cache="${3:+$wechat_build_root/module-cache}"
wechat_module_cache="${wechat_module_cache:-$wechat_repo_dir/.tmp/wechat-share-module-cache}"
mkdir -p "$wechat_app/Contents/MacOS" "$wechat_extension/Contents/MacOS" "$wechat_module_cache"
swiftc -swift-version 5 -module-cache-path "$wechat_module_cache" -target arm64-apple-macosx14.0 -framework AppKit -framework CryptoKit -parse-as-library "$wechat_source_dir/Shared.swift" "$wechat_source_dir/Host.swift" -o "$wechat_app/Contents/MacOS/WechatChatImport"
wechat_flag=CODEX_SHARE
if [[ "$wechat_variant" == workbench ]]; then wechat_flag=WORKBENCH_SHARE; fi
swiftc -D "$wechat_flag" -swift-version 5 -module-cache-path "$wechat_module_cache" -target arm64-apple-macosx14.0 -framework AppKit -framework CryptoKit -framework UniformTypeIdentifiers -parse-as-library -application-extension -Xlinker -e -Xlinker _NSExtensionMain -Xlinker -application_extension "$wechat_source_dir/Shared.swift" "$wechat_source_dir/ShareViewController.swift" -o "$wechat_extension/Contents/MacOS/WechatChatShare"
cp "$wechat_source_dir/Host-Info.plist" "$wechat_app/Contents/Info.plist"
cp "$wechat_source_dir/Share-Info.plist" "$wechat_extension/Contents/Info.plist"
if [[ "$wechat_variant" == workbench ]]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $wechat_bundle_id.ShareImport" "$wechat_extension/Contents/Info.plist"
    wechat_share_name='交给工作台分析聊天'
    if [[ "$wechat_bundle_id" == *.candidate ]]; then wechat_share_name='交给工作台候选分析聊天'; fi
    if [[ "$wechat_bundle_id" == *.development ]]; then wechat_share_name='交给工作台开发版分析聊天'; fi
    /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName $wechat_share_name" "$wechat_extension/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c "Add :WorkbenchTargetBundleId string $wechat_bundle_id" "$wechat_extension/Contents/Info.plist"
fi
wechat_revision="${4:-$(git -C "$wechat_repo_dir" rev-parse --short HEAD)}"
if [[ -z "${4:-}" ]] && { ! git -C "$wechat_repo_dir" diff --quiet HEAD -- apps/wechat-share skills/wechat-chat-analysis tests/test_wechat_chat_import.py || [ -n "$(git -C "$wechat_repo_dir" ls-files --others --exclude-standard -- apps/wechat-share skills/wechat-chat-analysis tests/test_wechat_chat_import.py)" ]; }; then
    wechat_revision="$wechat_revision-dirty"
fi
/usr/libexec/PlistBuddy -c "Add :WechatSourceRevision string $wechat_revision" "$wechat_app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleGetInfoString string 0.1.0 ($wechat_revision)" "$wechat_app/Contents/Info.plist"
codesign --sign - --entitlements "$wechat_source_dir/Share.entitlements" "$wechat_extension"
codesign --sign - --entitlements "$wechat_source_dir/Host.entitlements" "$wechat_app"
codesign --verify --deep --strict "$wechat_app"
printf '%s\n' "$wechat_app"
