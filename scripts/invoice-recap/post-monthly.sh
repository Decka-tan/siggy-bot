#!/usr/bin/env bash
# Monthly invoice recap, run on the VPS by cron on the 1st:
#
#   5 13 1 * * /opt/siggy-bot/scripts/invoice-recap/post-monthly.sh >> /home/ubuntu/invoice-recap.log 2>&1
#
# 13:05 server time (Asia/Shanghai) = 12:05 WIB, five minutes after Hari Pembalasan.
# Recaps the month that just ended, renders the banner with Chromium in a
# throwaway Playwright container (the 2GB box has no browser of its own) and
# posts it as Siggy.
#
#   post-monthly.sh [YYYY-MM] [--dry-run]

set -euo pipefail

REPO=/opt/siggy-bot
NODE=/opt/node-v24.22.1-linux-x64/bin/node
PW_IMAGE=siggy-recap-render:1.49.1
HERE="$REPO/scripts/invoice-recap"

MONTH=""
DRY=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY="--dry-run" ;;
    *) MONTH="$arg" ;;
  esac
done
# Default: the month before today in Jakarta.
[ -n "$MONTH" ] || MONTH="$(TZ=Asia/Jakarta date -d "$(TZ=Asia/Jakarta date +%Y-%m-01) -1 day" +%Y-%m)"
OUT="$HERE/out/$MONTH"

echo "== $(date -Is) recap $MONTH ${DRY}"
cd "$REPO"
# Build the renderer once (render.Dockerfile); later runs reuse it.
sudo -n docker image inspect "$PW_IMAGE" >/dev/null 2>&1 \
  || sudo -n docker build -q -t "$PW_IMAGE" -f "$HERE/render.Dockerfile" "$HERE"
"$NODE" "$HERE/recap.cjs" "$MONTH" "$REPO/discord-bot/data/invoices.json" "$OUT"

# As the image's own user: its Python packages are not on the path for another uid.
sudo -n docker run --rm --network host -e RECAP_BROWSER_CHANNEL= \
  -v "$HERE:/w:ro" -v "$OUT:/out" "$PW_IMAGE" python -X utf8 /w/render.py /out/banner.html
sudo -n chown "$(id -u):$(id -g)" "$OUT/banner.png"

"$NODE" "$HERE/post.cjs" "$OUT" $DRY
