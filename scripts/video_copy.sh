#!/bin/sh
# MueKru for the demo video: a private copy to record on.
#   scripts/video_copy.sh          (port 8830)
#   scripts/video_copy.sh 8831     (another port)
# - Copies data/ and media/ into a temp folder. Media are APFS clones, so no extra disk space.
# - Runs a rehearsal server there with the stage lesson (steps 3 to 5) and simulated consent
#   (a complete real record always wins). Every page says "Simulated consent", the download
#   stays blocked, and rehearsal passes are never counted.
# - Nothing recorded here touches the real data, the real learner count or the stage screens
#   on 8790 and 8791.
# - Starts from a clean reset. Shift R resets again between takes.
# - Ctrl C stops it and deletes the copy.
set -eu
cd "$(dirname "$0")/.."
PORT="${1:-8830}"
BASE="http://127.0.0.1:$PORT"
if curl -fs "$BASE/api/health" >/dev/null 2>&1; then
  echo "Port $PORT is busy. Try: scripts/video_copy.sh 8831"
  exit 1
fi
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
TMP="$(mktemp -d "${TMPDIR:-/tmp}/muekru-video.XXXXXX")"
cp -R data "$TMP/data"
mkdir -p "$TMP/media"
cp -cR media/. "$TMP/media/" 2>/dev/null || cp -R media/. "$TMP/media/"
MUEKRU_DATA_DIR="$TMP/data" MUEKRU_MEDIA_DIR="$TMP/media" "$PY" app/server.py --port "$PORT" --rehearsal --simulated --stage &
PID=$!
DONE=0
cleanup() {
  [ "$DONE" = 1 ] && return
  DONE=1
  kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  rm -rf "$TMP"
  echo
  echo "Video copy stopped and deleted."
}
trap cleanup INT TERM EXIT
up=0
for _ in $(seq 1 100); do
  if curl -fs "$BASE/api/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 0.1
done
if [ "$up" != 1 ]; then echo "The video copy did not start."; exit 1; fi
curl -fs -X POST -H "Content-Type: application/json" -d '{}' "$BASE/api/reset" >/dev/null 2>&1 || true
echo "Video copy: $BASE/lesson"
echo "Trainer page: $BASE/      Start here: $BASE/static/start.html"
echo "A rehearsal copy with simulated consent: say so in the video. Ctrl C stops it."
[ "${MUEKRU_NO_OPEN:-0}" = 1 ] || open "$BASE/lesson"
wait "$PID"
