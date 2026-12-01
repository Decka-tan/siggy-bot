#!/usr/bin/env bash
# Receiving end of the GitHub Actions deploy (.github/workflows/deploy-siggy-web.yml).
#
# Installed as root-owned /usr/local/sbin/siggy-web-ci-deploy and wired as the
# forced command of the CI key in ~ubuntu/.ssh/authorized_keys:
#
#   command="sudo /usr/local/sbin/siggy-web-ci-deploy",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... siggy-web-ci
#
# So that key can do exactly one thing, whatever command the client asks for:
# read a gzipped `docker save` of the siggy-web image from stdin and deploy it.
# The installed copy is what runs; editing this file in the repo changes
# nothing until it is copied over again by hand.

set -euo pipefail

IMAGE="ghcr.io/decka-tan/siggy-web:latest"
REPO="/opt/siggy-bot"
MAX_BYTES=$((2 * 1024 * 1024 * 1024)) # refuse anything over 2GB unpacked

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Unpack to disk first, capped, so a bad upload never reaches docker half-read.
gunzip -c | head -c "$MAX_BYTES" > "$tmp/image.tar"
[ -s "$tmp/image.tar" ] || { echo "empty upload"; exit 1; }

loaded="$(docker load -i "$tmp/image.tar")"
echo "$loaded"
# Only the siggy-web tag may come in through this door.
grep -qx "Loaded image: $IMAGE" <<<"$loaded" || { echo "unexpected image, refusing"; exit 1; }

# The run flags live in the repo script; bring it to main first. Only a
# fast-forward: a diverged checkout is left alone and reported. As the
# checkout's owner: root has no GitHub access here (1 Dec 2026, the first CI
# deploy ran the stale script because of that).
sudo -u "$(stat -c %U "$REPO")" git -C "$REPO" pull --ff-only -q origin main \
  || echo "warning: $REPO not fast-forwarded, using its current deploy script"

bash "$REPO/scripts/deploy-siggy-web.sh"
docker image prune -f >/dev/null
