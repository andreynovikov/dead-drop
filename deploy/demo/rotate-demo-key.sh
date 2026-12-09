#!/bin/sh
# Adds a fresh public upload key to the demo and publishes it for the landing page, which shows it
# from demo-key.txt (deploy/demo/README.md). dead-drop-demo-key.timer runs it daily.
#
# Each key expires after two days, so the previous one keeps working for a day after its successor
# appears (visitors with it remembered aren't cut off at once, and one failed run breaks nothing).
# A key copied elsewhere dies within two days, and every key brings a fresh daily volume.
#
# Settings, if the paths differ: COMPOSE_FILE (the demo's Compose file) and KEY_FILE.
set -eu

COMPOSE_FILE=${COMPOSE_FILE:-/www/dead-drop.space/deploy/demo/compose.yml}
KEY_FILE=${KEY_FILE:-/www/dead-drop.space/deploy/demo/site/demo-key.txt}

label="demo-$(date -u +%Y-%m-%d-%H%M%S)"
# The key is the only thing on stdout; the CLI's message goes to stderr (the journal). -T keeps a
# terminal from merging the two.
key=$(docker compose -f "$COMPOSE_FILE" exec -T dead-drop dead-drop keys add "$label" --expires 2d)

case $key in
  ddk_*) ;;
  *)
    echo "keys add printed no key; $KEY_FILE left unchanged" >&2
    exit 1
    ;;
esac

# Replace the file in one step, so the page never reads half of it.
tmp=$(mktemp "$KEY_FILE.XXXXXX")
printf '%s\n' "$key" >"$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$KEY_FILE"
echo "published demo key $label"
