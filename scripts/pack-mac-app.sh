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
APP="$RELEASE/内容工作台-${LABEL}.app"
DMG="$RELEASE/内容工作台-${LABEL}-arm64.dmg"

if [[ -e "$APP" || -e "$DMG" ]]; then
  echo "同名安装包已存在：$APP 或 $DMG" >&2
  exit 1
fi
if [[ ! -f web/dist/index.html || ! -d node_modules ]]; then
  echo "缺少 web/dist 或 node_modules；请先构建网页并安装项目依赖。" >&2
  exit 1
fi

/bin/mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app" "$RELEASE"
/usr/bin/ditto "$NODE_SOURCE" "$APP/Contents/MacOS/node"
/usr/bin/ditto scripts/mac-app-launcher.sh "$APP/Contents/MacOS/ContentWorkbench.sh"
/usr/bin/clang -arch arm64 -O2 scripts/mac-app-main.c -o "$APP/Contents/MacOS/ContentWorkbench"
/bin/chmod +x "$APP/Contents/MacOS/node" "$APP/Contents/MacOS/ContentWorkbench" "$APP/Contents/MacOS/ContentWorkbench.sh"

for item in package.json server packages vendor node_modules; do
  /usr/bin/ditto "$item" "$APP/Contents/Resources/app/$item"
done
/bin/mkdir -p "$APP/Contents/Resources/app/web"
/usr/bin/ditto web/dist "$APP/Contents/Resources/app/web/dist"

cat > "$APP/Contents/Info.plist" <<EOF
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
</dict></plist>
EOF

/usr/bin/plutil -lint "$APP/Contents/Info.plist"
/usr/bin/codesign --force --deep --sign - "$APP"
/usr/bin/codesign --verify --deep --strict "$APP"
/usr/bin/hdiutil create -volname "内容工作台 ${LABEL}" -srcfolder "$APP" -format UDZO "$DMG"
echo "APP=$APP"
echo "DMG=$DMG"
