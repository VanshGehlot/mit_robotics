#!/bin/bash
# Try the live coach with your key. Run it yourself, in your own terminal tab, so the key
# never goes into a chat, a file or a log:
#
#   ~/muekru/scripts/coach_try.sh probe      10 seconds: does the service take the key, our
#                                            settings, speak Thai, see a picture (a drawn red
#                                            circle), take mic audio? Prints plain lines. Cents.
#   ~/muekru/scripts/coach_try.sh test       one real 1 minute session with Chrome's fake camera
#                                            and mic (nobody is filmed). Writes a report in proof/
#                                            with the coach's words, speed and cost. A few cents.
#   ~/muekru/scripts/coach_try.sh rehearse   a rehearsal copy with the coach on, at
#                                            http://127.0.0.1:8808 (Simulated consent, stage lesson,
#                                            its own throwaway data). Ctrl+C stops it and deletes it.
#
# By default it uses the hackathon's relay (ws://relay.invalid:18890/v1, model
# realtime-voice-relay), so use the relay key from the organisers. For The voice service itself:
#   MUEKRU_COACH_BASE=https://voice.invalid MUEKRU_COACH_MODEL=realtime-voice scripts/coach_try.sh test
#
# The key is asked for without showing it, kept in this terminal's memory only, and handed to
# the programs this script starts. It is never written to disk or printed.
# 8790 (the learner tests) is never touched.
set -eu
cd "$(dirname "$0")/.."
MODE="${1:-}"
case "$MODE" in
  probe|test|rehearse) ;;
  *) echo "Use: scripts/coach_try.sh probe | test | rehearse"; exit 2 ;;
esac

# Never reuse a key from the environment (~/.zshrc sets VOICE_API_KEY for other tools):
# this script always asks, and hands the typed key on as MUEKRU_COACH_KEY only.
unset VOICE_API_KEY MUEKRU_COACH_KEY
export MUEKRU_COACH_BASE="${MUEKRU_COACH_BASE:-ws://relay.invalid:18890/v1}"
case "$MUEKRU_COACH_BASE" in
  ws://relay.invalid:18890*) export MUEKRU_COACH_MODEL="${MUEKRU_COACH_MODEL:-realtime-voice-relay}" ;;
esac
BASE="$MUEKRU_COACH_BASE"
echo "The key you type goes to: $BASE  (model: ${MUEKRU_COACH_MODEL:-realtime-voice})"
case "$BASE" in
  http://*|ws://*) echo "This link is NOT encrypted. Use the key the organisers gave for it, never a personal key." ;;
esac

printf "Paste the key here (it will not show), then press Enter: "
IFS= read -rs MUEKRU_COACH_KEY || MUEKRU_COACH_KEY=""
echo
case "$MUEKRU_COACH_KEY" in
  *[[:space:]]*|"") echo "That key is empty or has spaces in it. Nothing was run."; exit 2 ;;
esac
if [ "${#MUEKRU_COACH_KEY}" -lt 16 ]; then echo "That key is too short. Nothing was run."; exit 2; fi
case "$BASE" in
  http://*|ws://*)
    case "$MUEKRU_COACH_KEY" in
      sk-proj-*) echo "That looks like a personal project key. It must not go over an unencrypted link. Nothing was run."; exit 2 ;;
    esac ;;
esac
export MUEKRU_COACH_KEY

PY=.venv/bin/python
[ -x "$PY" ] || PY=python3

if [ "$MODE" = probe ]; then
  "$PY" scripts/relay_probe.py
  exit $?
fi
if [ "$MODE" = test ]; then
  case "$BASE" in
    ws://*|wss://*) node tests/coach_relay_live.mjs ;;
    *) node tests/coach_live.mjs ;;
  esac
  exit $?
fi

PORT=8808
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
WORK="$(mktemp -d /tmp/muekru_coach_rehearse.XXXXXX)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp -R "$SRC_DATA" "$WORK/data"
mkdir -p "$WORK/media"
cp -cR "$SRC_MEDIA/." "$WORK/media/" 2>/dev/null || cp -R "$SRC_MEDIA/." "$WORK/media/"

echo "Coach rehearsal copy: http://127.0.0.1:$PORT/lesson"
echo "Simulated consent, stage lesson, coach on. On screen 3 press K. Ctrl+C here stops it."
[ "${MUEKRU_NO_OPEN:-0}" = 1 ] || ( sleep 2; open "http://127.0.0.1:$PORT/" ) &
MUEKRU_DATA_DIR="$WORK/data" MUEKRU_MEDIA_DIR="$WORK/media" \
  "$PY" app/server.py --port "$PORT" --coach --simulated --stage
