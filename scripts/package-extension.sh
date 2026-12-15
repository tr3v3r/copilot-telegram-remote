#!/bin/bash
# Packages apps/vscode-extension into a .vsix without extra tooling (a VSIX is a zip with a manifest).
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
EXT="$SRC/apps/vscode-extension"
VERSION="$(node -p "require('$EXT/package.json').version")"
OUT="$SRC/dist/copilot-telegram-remote-$VERSION.vsix"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

[[ -f "$EXT/dist/extension.js" ]] || { echo "Build first: npm run build"; exit 1; }

mkdir -p "$STAGE/extension/dist" "$SRC/dist"
cp "$EXT/package.json" "$STAGE/extension/package.json"
cp "$EXT/dist/"*.js "$STAGE/extension/dist/"

cat > "$STAGE/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="copilot-telegram-remote" Version="$VERSION" Publisher="local" />
    <DisplayName>Copilot Telegram Remote</DisplayName>
    <Description xml:space="preserve">Connects VS Code to the local Copilot Telegram Remote service.</Description>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.95.0" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
XML

cat > "$STAGE/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>
XML

rm -f "$OUT"
(cd "$STAGE" && zip -qr -X "$OUT" "[Content_Types].xml" extension.vsixmanifest extension)
echo "$OUT"
