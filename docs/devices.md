# Room devices: Wi-Fi camera and Wio Terminal

A small camera looks at the trainee's table and a Wio Terminal sits beside them. The
trainer's page shows the teacher's clip beside the trainee's live picture. The laptop
finds the trainee's hands in that picture and compares a few plain facts with the
teacher's hands in the same step. When something is off for a few seconds, the Wio
beeps and says so in one line. The trainer can also send a line with one click.

Nothing here ticks a step, records a pass or opens the robot side. A trainer does.

## Start it

```
./scripts/station.sh                # the app plus the devices, on port 8790
PORT=8795 ./scripts/station.sh      # if the demo already runs on 8790
```

It prints this laptop's Wi-Fi address. Open `http://127.0.0.1:<port>/devices`.
`./scripts/station.sh --simulated` and every other option of the app work as usual.
`run.sh` and `app/server.py` are unchanged and know nothing about the devices.

## Flash the two devices (once per Wi-Fi)

1. In `firmware/camera/` and in `firmware/wio_terminal/`, copy `secrets.example.h` to `secrets.h`.
2. Fill in the Wi-Fi name, the password, this laptop's address and the port. `secrets.h` is never committed.
3. Flash `camera.ino` to the XIAO ESP32S3 Sense and `wio_terminal.ino` to the Wio Terminal.

The Wi-Fi must be 2.4 GHz with WPA2. A phone hotspot works: turn on "maximise compatibility".
If the laptop's address changes, change `SERVER_HOST` and flash again.

## On the page

1. **New practice session**: a session name, a trainee and the lesson they practise. A session has one lesson; assigning a trainee to another session removes them from the previous one.
2. Click the trainee's camera place and Wio place (or drag a device there).
3. Open the trainee (now at `/lesson/trainees?id=<trainee id>`). Prev and Next (or the arrow keys) move their step. The Wio follows in under a second.
4. The buttons under "Send to the Wio" send a line with a beep.
5. **Step recordings** (`/lesson/trainee?id=<trainee id>`) shows a grid: one card per lesson step with its teacher clip and words; click a card to move the trainee to that step.

## VQA check with Claude (A / done)

Pressing **A (done)** on the Wio sends the newest still picture from the trainee's camera
with the current step's description to Claude. Claude answers whether that step looks
achieved (JSON: `achieved`, `confidence`, `reason`). If `achieved` is true with
confidence at least 0.8, the trainee moves to the next step (the Wio beeps on the step
change and the `/devices` trainee view beeps and logs it); otherwise the result is shown
under the live picture and nothing moves. On the last step a passing check finishes the
lesson: the Wio shows its **Done** page and beeps. The same Done page appears when the
trainer presses Next on the last step or the trainee presses right on the Wio; Prev (or
left on the Wio) returns to the last step. The picture is sent and dropped; nothing is saved.

Needs the Anthropic SDK in `.venv` and Anthropic credentials on this laptop:

```
.venv/bin/pip install anthropic
ant auth login            # or: export ANTHROPIC_API_KEY=...
```

Off with `MUEKRU_VQA=0`. Other settings: `MUEKRU_VQA_MODEL` (default `claude-opus-5-5`),
`MUEKRU_VQA_CONFIDENCE` (0.8), `MUEKRU_VQA_TIMEOUT` (30 s). The trainee view shows
`VQA (Claude): not ready — ...` when the package or credentials are missing.

## What the hand check says

| On the Wio | When |
|:--|:--|
| Hands out of view. Work under the camera. | no hands in the picture for 4 s, in a step where the teacher's hands are visible |
| Use both hands, like the teacher. | the teacher uses two hands in this step, the trainee one, for 5 s |
| Slow down. Follow the teacher's pace. | moving about four times faster than the teacher for 4 s |
| Camera feed lost. Check the camera. | no picture for 4 s |

It waits 3 s after a step change, and each line stays quiet for a while after it spoke.
The instruction view shows only the current instruction. Press **B** to open the Wi-Fi status page, which refreshes the connection details as the device polls. It shows the Wi-Fi connection, signal, IP address and server reachability. On that page, **A** retries Wi-Fi, **C** returns to the instruction, and **B** toggles between the two views. Reconnect is also attempted automatically after a Wi-Fi failure.

On the instruction view, the two top buttons send "I need help" (left/C) and "Done, please check" (right/A) to the trainer.

## Rules it keeps

- The teacher's hand points never leave the server. Only "one hand or two" and a pace number are worked out from them.
- The trainee's picture and hand points are live only. Nothing is saved.
- His answer to "teach people" decides. If he said no, his clip and his steps are not shown here or on the Wio. Before his answers are in, the page says Rehearsal.
- A machine that is not this laptop can only do the two device check-ins. Pages, the camera picture and every other address are refused, unless you start with `--open-lan`.
- The Wio's screen has Latin letters only, so its lines are in English.

## Try it with no hardware

```
HOST=127.0.0.1 PORT=8795 ./scripts/station.sh
python3 tests/fake_devices.py --server http://127.0.0.1:8795 --video media/clip.mp4
.venv/bin/python tests/devices_flow.py        # the whole flow, 30 checks
```
