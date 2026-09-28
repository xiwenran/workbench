#!/bin/zsh

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "此打包脚本只支持 macOS arm64。" >&2
  exit 1
fi

NODE_SOURCE="$(command -v node)"
NODE_SOURCE="$(realpath "$NODE_SOURCE")"
VERSION="$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).version')"
COMMIT="$(git rev-parse --short=7 HEAD)"
LABEL="v${VERSION} (${COMMIT})"
RELEASE="$ROOT/dist/release"
APP="$RELEASE/内容工作台.app"
DMG="$RELEASE/内容工作台-arm64.dmg"

if [[ ! -f web/dist/index.html || ! -d node_modules ]]; then
  echo "缺少 web/dist 或 node_modules；请先构建网页并安装项目依赖。" >&2
  exit 1
fi

/bin/mkdir -p "$RELEASE"
STAGE="$(/usr/bin/mktemp -d "$RELEASE/.content-workbench-stage.XXXXXX")"
STAGED_APP="$STAGE/内容工作台.app"
STAGED_DMG="$STAGE/内容工作台-arm64.dmg"
/bin/mkdir -p "$STAGED_APP/Contents/MacOS" "$STAGED_APP/Contents/Resources/app"
/usr/bin/ditto "$NODE_SOURCE" "$STAGED_APP/Contents/MacOS/node"
CLANG_MODULE_CACHE_PATH="$STAGE/clang-cache" SWIFT_MODULE_CACHE_PATH="$STAGE/swift-cache" \
  /usr/bin/swiftc -O -module-cache-path "$STAGE/swift-cache" \
  -Xcc "-fmodules-cache-path=$STAGE/clang-cache" \
  -framework AppKit -framework WebKit scripts/mac-app-main.swift \
  -o "$STAGED_APP/Contents/MacOS/ContentWorkbench"
/bin/chmod +x "$STAGED_APP/Contents/MacOS/node" "$STAGED_APP/Contents/MacOS/ContentWorkbench"

for item in package.json server packages vendor node_modules; do
  /usr/bin/ditto "$item" "$STAGED_APP/Contents/Resources/app/$item"
done
/bin/mkdir -p "$STAGED_APP/Contents/Resources/app/web"
/usr/bin/ditto web/dist "$STAGED_APP/Contents/Resources/app/web/dist"

cat > "$STAGED_APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.xili.contentworkbench</string>
  <key>CFBundleName</key><string>内容工作台</string>
  <key>CFBundleDisplayName</key><string>内容工作台</string>
  <key>CFBundleExecutable</key><string>ContentWorkbench</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>CFBundleGetInfoString</key><string>${LABEL}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
EOF

/usr/bin/plutil -lint "$STAGED_APP/Contents/Info.plist"
/usr/bin/codesign --force --deep --sign - "$STAGED_APP"
/usr/bin/codesign --verify --deep --strict "$STAGED_APP"
/usr/bin/hdiutil create -volname "内容工作台" -srcfolder "$STAGED_APP" -format UDZO "$STAGED_DMG"
/usr/bin/hdiutil verify "$STAGED_DMG"

if [[ -e "$APP" ]]; then /bin/mv "$APP" "$STAGE/previous.app"; fi
if [[ -e "$DMG" ]]; then /bin/mv "$DMG" "$STAGE/previous.dmg"; fi
if ! /bin/mv "$STAGED_APP" "$APP"; then
  [[ -e "$STAGE/previous.app" ]] && /bin/mv "$STAGE/previous.app" "$APP"
  [[ -e "$STAGE/previous.dmg" ]] && /bin/mv "$STAGE/previous.dmg" "$DMG"
  exit 1
fi
if ! /bin/mv "$STAGED_DMG" "$DMG"; then
  /bin/mv "$APP" "$STAGED_APP"
  [[ -e "$STAGE/previous.app" ]] && /bin/mv "$STAGE/previous.app" "$APP"
  [[ -e "$STAGE/previous.dmg" ]] && /bin/mv "$STAGE/previous.dmg" "$DMG"
  exit 1
fi
echo "APP=$APP"
echo "DMG=$DMG"
echo "STAGE=$STAGE"
