#!/bin/sh
# MueKru for visitors: a private copy with the Start here page and the guided tour.
#   scripts/tour_copy.sh          (port 8817)
#   scripts/tour_copy.sh 8818     (another port)
# - Copies data/ and media/ into a temp folder. Media are APFS clones, so no extra disk space.
# - Runs a rehearsal server there with simulated consent (a complete real record always wins).
#   Every page says "Simulated consent", and rehearsal passes are never counted.
# - Nothing a visitor does touches the real data, the real learner count or the stage screen.
# - Ctrl C stops it and deletes the copy.
set -eu
cd "$(dirname "$0")/.."
PORT="${1:-8817}"
BASE="http://127.0.0.1:$PORT"
if curl -fs "$BASE/api/health" >/dev/null 2>&1; then
  echo "Port $PORT is busy. Try: scripts/tour_copy.sh 8818"
  exit 1
fi
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
TMP="$(mktemp -d "${TMPDIR:-/tmp}/muekru-visitors.XXXXXX")"
cp -R data "$TMP/data"
mkdir -p "$TMP/media"
cp -cR media/. "$TMP/media/" 2>/dev/null || cp -R media/. "$TMP/media/"
MUEKRU_DATA_DIR="$TMP/data" MUEKRU_MEDIA_DIR="$TMP/media" "$PY" app/server.py --port "$PORT" --simulated &
PID=$!
DONE=0
cleanup() {
  [ "$DONE" = 1 ] && return
  DONE=1
  kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  rm -rf "$TMP"
  echo
  echo "Visitor copy stopped and deleted."
}
trap cleanup INT TERM EXIT
up=0
for _ in $(seq 1 100); do
  if curl -fs "$BASE/api/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 0.1
done
if [ "$up" != 1 ]; then echo "The visitor copy did not start."; exit 1; fi
echo "Visitor copy: $BASE/static/start.html"
echo "A rehearsal copy: nothing here changes the real data or the real learner count. Ctrl C stops it."
[ "${MUEKRU_NO_OPEN:-0}" = 1 ] || open "$BASE/static/start.html"
wait "$PID"
