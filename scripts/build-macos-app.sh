#!/bin/bash
# Builds "Copilot Remote.app" (menu bar app + bundled Node.js runtime + server) and a .dmg into dist/.
#   ./scripts/build-macos-app.sh               native architecture
#   ./scripts/build-macos-app.sh --universal   Apple silicon + Intel
#   NODE_VERSION=v24.12.0 ./scripts/build-macos-app.sh   pin the bundled Node.js (default: latest LTS)
set -euo pipefail

ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }
[[ "$(uname -s)" == "Darwin" ]] || die "macOS only."

SRC="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$SRC/build/macos"
APP_NAME="Copilot Remote"
APP="$SRC/dist/$APP_NAME.app"
UNIVERSAL=0
[[ "${1:-}" == "--universal" ]] && UNIVERSAL=1
if [[ $UNIVERSAL == 1 ]]; then ARCHS=(arm64 x86_64); else ARCHS=("$(uname -m)"); fi
VERSION="$(node -p "require('$SRC/package.json').version")"
EXT_VERSION="$(node -p "require('$SRC/apps/vscode-extension/package.json').version")"
mkdir -p "$BUILD" "$SRC/dist"

echo "1/6 Building TypeScript + VS Code extension"
cd "$SRC"
npm install --no-audit --no-fund --loglevel=error
npm run build --silent
VSIX="$("$SRC/scripts/package-extension.sh")"
ok "$(basename "$VSIX")"

echo "2/6 Fetching Node.js runtime"
NODE_VERSION="${NODE_VERSION:-$(curl -fsSL https://nodejs.org/dist/index.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).find(r=>r.lts).version))')}"
NODE_DIR="$BUILD/node-$NODE_VERSION"
mkdir -p "$NODE_DIR"
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$NODE_DIR/SHASUMS256.txt"
NODE_BINS=()
for arch in "${ARCHS[@]}"; do
  narch=$([[ $arch == x86_64 ]] && echo x64 || echo arm64)
  tarball="node-$NODE_VERSION-darwin-$narch.tar.gz"
  if [[ ! -f "$NODE_DIR/$tarball" ]] || ! (cd "$NODE_DIR" && grep " $tarball\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null 2>&1); then
    curl -fL# "https://nodejs.org/dist/$NODE_VERSION/$tarball" -o "$NODE_DIR/$tarball"
  fi
  (cd "$NODE_DIR" && grep " $tarball\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null) || die "Checksum mismatch for $tarball"
  tar -xzf "$NODE_DIR/$tarball" -C "$NODE_DIR" "node-$NODE_VERSION-darwin-$narch/bin/node"
  NODE_BINS+=("$NODE_DIR/node-$NODE_VERSION-darwin-$narch/bin/node")
done
ok "Node.js $NODE_VERSION (${ARCHS[*]})"

echo "3/6 Staging server (production dependencies only)"
STAGE="$BUILD/server"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp package.json package-lock.json "$STAGE/"
for ws in $(node -p "require('./package.json').workspaces.join(' ')"); do
  mkdir -p "$STAGE/$ws"
  cp "$ws/package.json" "$STAGE/$ws/"
  [[ "$ws" == apps/vscode-extension ]] && continue
  rsync -a --exclude '*.tsbuildinfo' --exclude '*.d.ts' --exclude '*.map' "$ws/dist" "$STAGE/$ws/"
done
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
rm -rf "$STAGE/apps/vscode-extension" "$STAGE/node_modules/copilot-telegram-remote" "$STAGE/node_modules/.package-lock.json"
ok "$(du -sh "$STAGE" | cut -f1) server"

echo "4/6 Building menu bar app"
SWIFT_ARCH_ARGS=()
for arch in "${ARCHS[@]}"; do SWIFT_ARCH_ARGS+=(--arch "$arch"); done
(cd "$SRC/apps/macos" && swift build -c release "${SWIFT_ARCH_ARGS[@]}" --scratch-path "$BUILD/swift")
BIN="$(cd "$SRC/apps/macos" && swift build -c release "${SWIFT_ARCH_ARGS[@]}" --scratch-path "$BUILD/swift" --show-bin-path)/CopilotRemote"
[[ -x "$BIN" ]] || die "Swift build failed"
ok "CopilotRemote binary"

echo "5/6 Assembling $APP_NAME.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Helpers" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/CopilotRemote"
if [[ ${#NODE_BINS[@]} -gt 1 ]]; then lipo -create "${NODE_BINS[@]}" -output "$APP/Contents/Helpers/node"; else cp "${NODE_BINS[0]}" "$APP/Contents/Helpers/node"; fi
rsync -a "$STAGE/" "$APP/Contents/Resources/server/"
cp "$VSIX" "$APP/Contents/Resources/copilot-telegram-remote.vsix"

ICONSET="$BUILD/AppIcon.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
swift "$SRC/scripts/macos/make-icon.swift" "$BUILD/icon-1024.png"
for s in 16 32 128 256 512; do
  sips -z $s $s "$BUILD/icon-1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$BUILD/icon-1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleIdentifier</key><string>com.copilot-telegram-remote.app</string>
  <key>CFBundleExecutable</key><string>CopilotRemote</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CTRExtensionVersion</key><string>$EXT_VERSION</string>
  <key>CTRNodeVersion</key><string>$NODE_VERSION</string>
  <key>CTRBuildId</key><string>$(date -u +%Y%m%d%H%M%S)</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHumanReadableCopyright</key><string>Local build</string>
</dict>
</plist>
PLIST
plutil -lint "$APP/Contents/Info.plist" >/dev/null

# Ad-hoc signature (no Apple Developer ID). The node helper is signed first, then the app seals everything else.
codesign --force --sign - "$APP/Contents/Helpers/node"
codesign --force --sign - "$APP"
codesign --verify --strict "$APP" || die "Code signature invalid"
"$APP/Contents/Helpers/node" -e "require('node:sqlite')" || die "Bundled Node.js lacks node:sqlite"
ok "$APP ($(du -sh "$APP" | cut -f1))"

echo "6/6 Creating disk image"
DMG="$SRC/dist/Copilot-Remote-$VERSION.dmg"
DMG_STAGE="$BUILD/dmg"
rm -rf "$DMG_STAGE" "$DMG" && mkdir -p "$DMG_STAGE"
cp -R "$APP" "$DMG_STAGE/"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG"
rm -rf "$DMG_STAGE"
ok "$DMG ($(du -sh "$DMG" | cut -f1))"
echo
echo "Install: open the .dmg, drag \"$APP_NAME\" to Applications, open it, paste your bot token."
