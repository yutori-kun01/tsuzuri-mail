#!/bin/sh
# ホーム画面用のアイコン（PNG）を作り、packages/server/src/admin/app-icons.ts に書き出す。
# ロゴ（packages/server/src/ui/theme.ts の logoMark）を変えたら、これを実行し直す。Docker が必要。
# 明朝の「綴」を描くため、Noto Serif CJK の入ったコンテナで SVG を PNG にする。
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# iOS・Android は角を自分で丸めるので、背景は角丸にしない（全面に塗る）
cat > "$WORK/icon.svg" <<'SVG'
<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14808f"/><stop offset=".55" stop-color="#0e6b7b"/><stop offset="1" stop-color="#092832"/></linearGradient></defs>
<rect width="64" height="64" fill="url(#g)"/>
<text x="32" y="41" text-anchor="middle" font-family="Noto Serif CJK JP" font-weight="600" font-size="34" fill="#ffffff">綴</text>
<path d="M13 49c10 2.4 24 2.2 38-3.2" fill="none" stroke="#a4dee0" stroke-width="2.2" stroke-linecap="round"/></svg>
SVG
docker run --rm -v "$WORK:/w" debian:bookworm-slim sh -c '
  apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends librsvg2-bin fonts-noto-cjk >/dev/null &&
  for s in 180 192 512; do rsvg-convert -w $s -h $s /w/icon.svg -o /w/icon-$s.png; done && chmod a+r /w/*.png'
{
  echo "// scripts/render-app-icons.sh が作るファイル。手で直さない"
  echo "// ホーム画面に追加したときのアイコン（PNG を base64 にしたもの）"
  for s in 180 192 512; do echo "export const ICON_${s}_PNG_BASE64 = \"$(base64 -w0 "$WORK/icon-$s.png")\";"; done
} > "$ROOT/packages/server/src/admin/app-icons.ts"
cp "$WORK/icon-512.png" "${ICON_PREVIEW:-/dev/null}" 2>/dev/null || true
echo "wrote packages/server/src/admin/app-icons.ts"
