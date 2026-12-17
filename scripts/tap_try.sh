#!/bin/bash
# The teacher's tap. Run it yourself, in your own terminal tab, so the AI model key never
# goes into a chat, a file or a log:
#
#   ~/muekru/scripts/tap_try.sh setup      no key needed. A rehearsal copy at
#                                          http://127.0.0.1:8812 with the setup page open:
#                                          pick the camera, mark the square, take your
#                                          photos of right and wrong parts, test the band.
#   ~/muekru/scripts/tap_try.sh prove      time the models in MUEKRU_TAP_MODELS on your photos and pick one.
#                                          Writes proof/tap_prove.md. A few cents.
#   ~/muekru/scripts/tap_try.sh rehearse   the rehearsal copy with the tap ON (Simulated
#                                          consent, stage lesson, throwaway lesson data).
#                                          On screen 3: Space checks the part, W is the
#                                          trainer's tap, Q stops the band, T ticks.
#
# The key is asked for without showing it, kept in this terminal's memory only, and handed
# to the programs this script starts. It is never written to disk or printed.
# Your setup (camera, square, photos, model pick) is kept in data/tap and shared by all
# three. 8790 and 8791 are never touched. Ctrl+C stops the copy and deletes it.
set -eu
cd "$(dirname "$0")/.."
MODE="${1:-}"
case "$MODE" in
  setup|prove|rehearse) ;;
  *) echo "Use: scripts/tap_try.sh setup   or   prove   or   rehearse"; exit 2 ;;
esac

PY=.venv/bin/python
[ -x "$PY" ] || PY=python3
export MUEKRU_TAP_DIR="${MUEKRU_TAP_DIR:-$PWD/data/tap}"
mkdir -p "$MUEKRU_TAP_DIR"

if [ "$MODE" != setup ] && [ -z "${MUEKRU_TAP_KEY:-}" ]; then
  printf "Paste your AI model API key here (it will not show), then press Enter.\n"
  printf "(Key already in MUEKRU_TAP_KEY? Just press Enter.): "
  IFS= read -rs MUEKRU_TAP_KEY
  echo
  case "$MUEKRU_TAP_KEY" in
    "") unset MUEKRU_TAP_KEY ;;
    sk-*) export MUEKRU_TAP_KEY ;;
    *) echo "That does not look like an AI model API key (it starts with sk-). Nothing was run."; exit 2 ;;
  esac
fi

if [ "$MODE" = prove ]; then
  exec "$PY" scripts/tap_prove.py
fi

PORT=8812
if curl -s -m 1 -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
  echo "Port $PORT is busy. Stop what runs there first."
  exit 2
fi
SRC_DATA="${MUEKRU_PREVIEW_DATA:-/tmp/muekru_preview/data}"
SRC_MEDIA="${MUEKRU_PREVIEW_MEDIA:-/tmp/muekru_preview/media}"
if [ ! -d "$SRC_DATA" ] || [ ! -d "$SRC_MEDIA" ]; then
  echo "The rehearsal data is missing ($SRC_DATA). Ask the AI model to rebuild the preview copy."
  exit 2
fi
WORK="$(mktemp -d /tmp/muekru_tap_rehearse.XXXXXX)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp -R "$SRC_DATA" "$WORK/data"
mkdir -p "$WORK/media"
cp -cR "$SRC_MEDIA/." "$WORK/media/" 2>/dev/null || cp -R "$SRC_MEDIA/." "$WORK/media/"

if [ "$MODE" = setup ]; then
  PAGE="http://127.0.0.1:$PORT/static/tapsetup.html"
  echo "Setup page: $PAGE"
  echo "Open the table view on the projector too: http://127.0.0.1:$PORT/static/table.html"
else
  PAGE="http://127.0.0.1:$PORT/"
  echo "Tap rehearsal: $PAGE   (table view: http://127.0.0.1:$PORT/static/table.html)"
  echo "On screen 3: Space checks the part, W trainer's tap, Q stop band, T tick."
fi
echo "Ctrl+C here stops it."
[ "${MUEKRU_NO_OPEN:-0}" = 1 ] || ( sleep 2; open "$PAGE" ) &
MUEKRU_DATA_DIR="$WORK/data" MUEKRU_MEDIA_DIR="$WORK/media" \
  "$PY" app/server.py --port "$PORT" --tap --simulated --stage
