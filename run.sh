#!/bin/bash
# Start the MueKru demo. One command, works offline.
#   ./run.sh               start and open the browser
#   ./run.sh --rehearsal   passes are saved as rehearsal and not counted
#   ./run.sh --simulated   rehearse as if the worker said yes, while his real
#                          answers are not in. Every page says SIMULATED, passes
#                          are rehearsal, and the download stays shut
#   ./run.sh --stage       stage lesson: the learner is tested on steps 3, 4 and 5
#                          only, in Thai, Burmese or English. Its pass never counts
#                          for the full lesson. Add --simulated if his answers are not in
#   ./run.sh --coach       allow the optional live coach (needs the internet and
#                          VOICE_API_KEY in the environment). Never for the learner tests
#   ./run.sh --tap         allow the optional teacher's tap (camera check of the part, wristband).
#                          Needs an AI model key in the environment for the check. Off by default
#   ./run.sh --serial      read the Wio Terminal over USB serial (firmware USE_SERIAL = true);
#                          finds /dev/cu.usbmodem*. --serial=/dev/cu.usbmodemXXXX picks one
#   ./run.sh --no-open     start without opening the browser
#   ./run.sh --kiosk       stage mode: full screen Chrome window, voice plays
#                          without a click, no translate pop up, screen stays awake
set -eu
cd "$(dirname "$0")"

PORT=8790
HOST="${HOST:-0.0.0.0}"  # listen on the LAN so the Wi-Fi camera and Wio Terminal can reach the server
URL="http://127.0.0.1:$PORT"
OPEN=1
KIOSK=0
SERVER_ARGS=""

for arg in "$@"; do
  case "$arg" in
    --rehearsal) SERVER_ARGS="$SERVER_ARGS --rehearsal" ;;
    --simulated) SERVER_ARGS="$SERVER_ARGS --simulated" ;;
    --stage) SERVER_ARGS="$SERVER_ARGS --stage" ;;
    --coach) SERVER_ARGS="$SERVER_ARGS --coach" ;;
    --tap) SERVER_ARGS="$SERVER_ARGS --tap" ;;
    --serial) SERVER_ARGS="$SERVER_ARGS --serial auto" ;;
    --stage=*) SERVER_ARGS="$SERVER_ARGS $arg" ;;
    --serial=*) SERVER_ARGS="$SERVER_ARGS $arg" ;;
    --no-open) OPEN=0 ;;
    --kiosk) KIOSK=1 ;;
    *) echo "Unknown option: $arg (use --rehearsal, --simulated, --stage, --coach, --tap, --serial, --no-open or --kiosk)"; exit 2 ;;
  esac
done

if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi

open_page() {
  if [ "$KIOSK" = 1 ] && [ -d "/Applications/Google Chrome.app" ]; then
    # A separate Chrome profile, so the presenter's own tabs and pop ups stay out of it.
    open -na "Google Chrome" --args --user-data-dir="${TMPDIR:-/tmp}/muekru-kiosk" \
      --app="$URL" --start-fullscreen --autoplay-policy=no-user-gesture-required \
      --disable-features=Translate --no-first-run --no-default-browser-check
  else
    open "$URL"
  fi
}

if curl -fs "$URL/api/health" >/dev/null 2>&1; then
  echo "MueKru is already running at $URL"
  [ "$OPEN" = 1 ] && open_page
  exit 0
fi

# shellcheck disable=SC2086
"$PY" app/server.py --host "$HOST" --port "$PORT" $SERVER_ARGS &
PID=$!
trap 'kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null; echo; echo "MueKru stopped."' INT TERM

ready=0
for _ in $(seq 1 100); do
  if curl -fs "$URL/api/health" >/dev/null 2>&1; then ready=1; break; fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.1
done
if [ "$ready" != 1 ]; then
  echo "MueKru did not start. See the message above."
  kill "$PID" 2>/dev/null || true
  exit 1
fi

echo "Open $URL   (press H in the page for presenter keys, Ctrl-C here to stop)"
if [ "$KIOSK" = 1 ]; then
  caffeinate -dims -w "$PID" &  # keep the screen awake while the app runs
  echo "Stage mode: full screen Chrome, screen kept awake. Quit that Chrome window with Cmd Q."
fi
[ "$OPEN" = 1 ] && open_page
wait "$PID"
