#!/bin/bash
set -euo pipefail
wechat_source_dir="$(cd "$(dirname "$0")" && pwd)"
wechat_repo_dir="$(cd "$wechat_source_dir/../.." && pwd)"
mkdir -p "$wechat_repo_dir/.tmp"
wechat_build_dir="$(mktemp -d "$wechat_repo_dir/.tmp/wechat-share-build.XXXXXX")"
wechat_app="$wechat_build_dir/WechatChatImport.app"
wechat_extension="$wechat_app/Contents/PlugIns/WechatChatShare.appex"
wechat_module_cache="$wechat_repo_dir/.tmp/wechat-share-module-cache"
mkdir -p "$wechat_app/Contents/MacOS" "$wechat_extension/Contents/MacOS" "$wechat_module_cache"
swiftc -swift-version 5 -module-cache-path "$wechat_module_cache" -target arm64-apple-macosx14.0 -framework AppKit -framework CryptoKit -parse-as-library "$wechat_source_dir/Shared.swift" "$wechat_source_dir/Host.swift" -o "$wechat_app/Contents/MacOS/WechatChatImport"
swiftc -swift-version 5 -module-cache-path "$wechat_module_cache" -target arm64-apple-macosx14.0 -framework AppKit -framework CryptoKit -framework UniformTypeIdentifiers -parse-as-library -application-extension -Xlinker -e -Xlinker _NSExtensionMain -Xlinker -application_extension "$wechat_source_dir/Shared.swift" "$wechat_source_dir/ShareViewController.swift" -o "$wechat_extension/Contents/MacOS/WechatChatShare"
cp "$wechat_source_dir/Host-Info.plist" "$wechat_app/Contents/Info.plist"
cp "$wechat_source_dir/Share-Info.plist" "$wechat_extension/Contents/Info.plist"
wechat_revision="$(git -C "$wechat_repo_dir" rev-parse --short HEAD)"
if ! git -C "$wechat_repo_dir" diff --quiet HEAD -- apps/wechat-share skills/wechat-chat-analysis tests/test_wechat_chat_import.py || [ -n "$(git -C "$wechat_repo_dir" ls-files --others --exclude-standard -- apps/wechat-share skills/wechat-chat-analysis tests/test_wechat_chat_import.py)" ]; then
    wechat_revision="$wechat_revision-dirty"
fi
/usr/libexec/PlistBuddy -c "Add :WechatSourceRevision string $wechat_revision" "$wechat_app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleGetInfoString string 0.1.0 ($wechat_revision)" "$wechat_app/Contents/Info.plist"
codesign --sign - --entitlements "$wechat_source_dir/Share.entitlements" "$wechat_extension"
codesign --sign - --entitlements "$wechat_source_dir/Host.entitlements" "$wechat_app"
codesign --verify --deep --strict "$wechat_app"
printf '%s\n' "$wechat_app"
