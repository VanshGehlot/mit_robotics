"""Tests for the teacher's tap (app/tap.py, app/band.py). Standard library only, no network.

Run from the muekru folder:
    .venv/bin/python -m unittest -v tests/test_tap.py

The model is faked (MUEKRU_TAP_FAKE) and so is the hand guard, except in one test that
runs the real guard on a plain picture. The band is a fake on a pseudo terminal.
"""
import base64
import json
import os
import pty
import select
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_app import ROOT, Server, make_labels  # noqa: E402


def jpeg(color=(200, 200, 200), size=64) -> bytes:
    """A small plain JPEG made with ffmpeg (already needed by the other tests)."""
    r, g, b = color
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"color=c=0x{r:02x}{g:02x}{b:02x}:s={size}x{size}",
         "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-"],
        capture_output=True, check=True).stdout
    assert out[:3] == b"\xff\xd8\xff"
    return out


PHOTO = None


def photo_b64() -> str:
    global PHOTO
    if PHOTO is None:
        PHOTO = base64.b64encode(jpeg()).decode()
    return PHOTO


class FakeBand:
    """Speaks the band's lines on a pseudo terminal, and remembers what it was sent."""

    def __init__(self):
        self.master, slave = pty.openpty()
        self.port = os.ttyname(slave)
        self.slave = slave
        self.got = []
        self.alive = True
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        buf = b""
        try:
            os.write(self.master, b"MUEKRU-BAND 1\n")
            while self.alive:
                r, _, _ = select.select([self.master], [], [], 0.1)
                if not r:
                    continue
                chunk = os.read(self.master, 64)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    cmd = line.decode("ascii", "replace").strip()
                    if not cmd:
                        continue
                    if cmd == "?":
                        os.write(self.master, b"MUEKRU-BAND 1\n")
                    else:
                        self.got.append(cmd)
                        os.write(self.master, b"OK\n")
        except (OSError, ValueError):
            pass

    def unplug(self):
        if not self.alive:
            return
        self.alive = False
        self.thread.join(timeout=2)
        for fd in (self.master, self.slave):
            try:
                os.close(fd)
            except OSError:
                pass


class TapTests(unittest.TestCase):
    def start(self, fake="not_yet", guard="clear", on=True, band=None, refs=True, **kw):
        env = {"MUEKRU_TAP_FAKE": fake, "MUEKRU_TAP_FAKE_GUARD": guard,
               "MUEKRU_BAND_PORT": band.port if band else "/dev/null-no-band"}
        if on:
            env["MUEKRU_TAP"] = "1"
        srv = Server(kw.pop("labels", make_labels()), env=env, **kw)

        def stop():
            err = srv.close()
            self.assertNotIn("Traceback", err)
        self.addCleanup(stop)
        if refs:
            for sid in (1, 2, 3):
                d = srv.data / "tap" / "tap_refs" / f"step{sid}"
                d.mkdir(parents=True, exist_ok=True)
                for name in ("right_1", "right_2", "wrong_1", "wrong_2"):
                    (d / f"{name}.jpg").write_bytes(jpeg())
        return srv

    def ready(self, srv):
        """Teach people on, the learner agreed."""
        srv.post("/api/consent", {"kind": "lesson", "value": True})
        code, st = srv.post("/api/tap/agree", {"ok": True})
        self.assertEqual(code, 200, st)
        self.assertTrue(st["agreed"])

    def files(self, srv):
        return sorted(str(p.relative_to(srv.dir)) for p in srv.dir.rglob("*") if p.is_file())

    # ---- off by default ----
    def test_off_by_default_and_nothing_changes(self):
        srv = self.start(on=False, refs=False)
        self.assertEqual(srv.state()["tap"], {"enabled": False})
        code, raw, _ = srv.get("/api/tap/status")
        self.assertEqual((code, json.loads(raw)), (200, {"enabled": False}))
        for path in ("/api/tap/agree", "/api/tap/check", "/api/tap/manual", "/api/tap/band", "/api/tap/sample"):
            code, body = srv.post(path, {"ok": True, "jpeg": photo_b64()})
            self.assertEqual(code, 409, path)
            self.assertIn("off", body["error"])
        self.assertFalse((srv.data / "tap" / "tap_log.json").exists())

    # ---- the learner agrees first ----
    def test_no_photo_before_she_agrees(self):
        srv = self.start()
        srv.post("/api/consent", {"kind": "lesson", "value": True})
        code, body = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual(code, 409)
        self.assertIn("agree", body["error"])
        self.assertFalse((srv.data / "tap" / "tap_log.json").exists())

    def test_agreement_ends_with_the_run(self):
        srv = self.start()
        self.ready(srv)
        srv.post("/api/reset")
        self.assertFalse(json.loads(srv.get("/api/tap/status")[1])["agreed"])

    def test_teach_people_off_blocks_the_check(self):
        srv = self.start()
        self.ready(srv)
        srv.post("/api/consent", {"kind": "lesson", "value": False})
        code, _ = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual(code, 409)

    # ---- the check ----
    def test_not_yet_taps_and_never_ticks(self):
        band = FakeBand()
        self.addCleanup(band.unplug)
        srv = self.start(fake="not_yet", band=band)
        self.ready(srv)
        for _ in range(60):
            if json.loads(srv.get("/api/tap/status")[1])["band"]["connected"]:
                break
            time.sleep(0.1)
        before = srv.state()
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual(code, 200, r)
        self.assertEqual((r["result"], r["by"], r["checked_by"]), ("not_yet", "camera", "Checked by camera"))
        self.assertTrue(r["fix"]["th"] and r["fix"]["my"] and r["fix"]["en"])
        self.assertTrue(r["tapped"])
        self.assertIn("N", band.got)
        after = srv.state()
        self.assertEqual(after["state"]["ticks"], before["state"]["ticks"])
        self.assertEqual(after["robot_open"], before["robot_open"])
        self.assertEqual(after["state"]["step"], before["state"]["step"])

    def test_right_does_not_tick_either(self):
        band = FakeBand()
        self.addCleanup(band.unplug)
        srv = self.start(fake="right", band=band)
        self.ready(srv)
        time.sleep(1.5)
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"]), (200, "right"))
        self.assertEqual(r["fix"], {"th": "", "my": "", "en": ""})
        self.assertEqual(srv.state()["state"]["ticks"], [])
        self.assertNotIn("N", band.got)

    def test_cant_tell_no_tap_trainer_checks(self):
        band = FakeBand()
        self.addCleanup(band.unplug)
        srv = self.start(fake="cant_tell", band=band)
        self.ready(srv)
        time.sleep(1.5)
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"], r["please_check"]), (200, "cant_tell", "Trainer, please check"))
        self.assertFalse(r["tapped"])
        self.assertEqual([c for c in band.got if c in ("N", "R")], [])

    def test_no_answer_in_4_seconds_is_no_tap(self):
        srv = self.start(fake="slow")
        self.ready(srv)
        t0 = time.time()
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        took = time.time() - t0
        self.assertEqual((code, r["result"], r["why"]), (200, "cant_tell", "timeout"))
        self.assertLess(took, 5.5)
        self.assertFalse(r["tapped"])
        # and the next check works again (the slow worker was replaced)
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual(code, 200)

    def test_no_internet_is_no_tap(self):
        srv = self.start(fake="error")
        self.ready(srv)
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"], r["why"]), (200, "cant_tell", "offline"))

    def test_hand_or_face_in_the_photo_is_a_retake_and_is_not_logged(self):
        for found in ("hand", "face"):
            srv = self.start(fake="right", guard=found)
            self.ready(srv)
            code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
            self.assertEqual((code, r), (200, {"retake": True, "found": found}))
            self.assertFalse((srv.data / "tap" / "tap_log.json").exists())

    def test_no_reference_photos_is_cant_tell(self):
        srv = self.start(fake="right", refs=False)
        self.ready(srv)
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"], r["why"]), (200, "cant_tell", "no_refs"))

    def test_bad_photo_is_refused(self):
        srv = self.start()
        self.ready(srv)
        for bad in ("", "not base64 !!", base64.b64encode(b"GIF89a....").decode()):
            code, _ = srv.post("/api/tap/check", {"jpeg": bad})
            self.assertEqual(code, 400)

    # ---- privacy ----
    def test_her_photo_is_never_saved_and_the_log_has_only_the_result(self):
        srv = self.start(fake="not_yet")
        self.ready(srv)
        before = set(self.files(srv))
        srv.post("/api/tap/check", {"jpeg": photo_b64()})
        new = set(self.files(srv)) - before
        self.assertEqual(new, {"data/tap/tap_log.json"})
        rows = json.loads((srv.data / "tap" / "tap_log.json").read_text())
        self.assertEqual(len(rows), 1)
        self.assertEqual(sorted(rows[0]), ["at", "by", "result", "step"])
        self.assertEqual((rows[0]["result"], rows[0]["by"]), ("not_yet", "camera"))
        raw = jpeg()
        for p in srv.dir.rglob("*"):
            if p.is_file() and "tap_refs" not in str(p) and p.stat().st_size < 5_000_000:
                self.assertNotIn(raw[:64], p.read_bytes(), p)

    def test_end_forgets_the_agreement_and_the_last_answer(self):
        srv = self.start(fake="not_yet")
        self.ready(srv)
        srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertIsNotNone(json.loads(srv.get("/api/tap/status")[1])["last"])
        code, st = srv.post("/api/tap/end")
        self.assertEqual((code, st["agreed"], st["last"]), (200, False, None))

    # ---- the trainer's tap by hand ----
    def test_trainers_tap_says_trainer_never_ai(self):
        band = FakeBand()
        self.addCleanup(band.unplug)
        srv = self.start(band=band)
        time.sleep(1.5)
        code, r = srv.post("/api/tap/manual")
        self.assertEqual(code, 200)
        self.assertEqual((r["by"], r["label"], r["checked_by"]), ("trainer", "Trainer's tap", "Checked by trainer"))
        self.assertNotIn("AI", json.dumps(r))
        self.assertIn("N", band.got)
        self.assertEqual(json.loads((srv.data / "tap" / "tap_log.json").read_text())[0]["by"], "trainer")

    # ---- the band ----
    def test_band_off_carries_on(self):
        srv = self.start(fake="not_yet")
        self.ready(srv)
        st = json.loads(srv.get("/api/tap/status")[1])
        self.assertFalse(st["band"]["connected"])
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"], r["tapped"]), (200, "not_yet", False))

    def test_band_unplugged_mid_way_carries_on(self):
        band = FakeBand()
        srv = self.start(fake="not_yet", band=band)
        self.ready(srv)
        time.sleep(1.5)
        self.assertTrue(srv.post("/api/tap/check", {"jpeg": photo_b64()})[1]["tapped"])
        band.unplug()
        code, r = srv.post("/api/tap/check", {"jpeg": photo_b64()})
        self.assertEqual((code, r["result"], r["tapped"]), (200, "not_yet", False))
        for _ in range(80):
            if not json.loads(srv.get("/api/tap/status")[1])["band"]["connected"]:
                break
            time.sleep(0.1)
        self.assertFalse(json.loads(srv.get("/api/tap/status")[1])["band"]["connected"])
        self.assertEqual(srv.get("/api/state")[0], 200)

    def test_band_test_strength_and_stop(self):
        band = FakeBand()
        self.addCleanup(band.unplug)
        srv = self.start(band=band)
        time.sleep(1.5)
        self.assertTrue(srv.post("/api/tap/band", {"action": "test"})[1]["ok"])
        self.assertEqual(srv.post("/api/tap/band", {"action": "strength", "value": 90})[1]["band"]["strength"], 90)
        srv.post("/api/tap/band", {"action": "stop"})
        self.assertIn("T", band.got)
        self.assertIn("P90", band.got)
        self.assertIn("S", band.got)

    # ---- setup: the trainer's own photos ----
    def test_samples_and_references(self):
        srv = self.start(refs=False)
        for kind in ("right", "wrong"):
            for _ in range(3):
                code, st = srv.post("/api/tap/sample", {"step": 2, "kind": kind, "jpeg": photo_b64()})
                self.assertEqual(code, 200, st)
        row = next(s for s in st["steps"] if s["id"] == 2)
        self.assertEqual((row["right"], row["wrong"], row["refs"]), (3, 3, False))
        code, st = srv.post("/api/tap/refs", {"step": 2})
        self.assertTrue(next(s for s in st["steps"] if s["id"] == 2)["refs"])
        self.assertEqual(srv.post("/api/tap/refs", {"step": 1})[0], 409)
        srv.post("/api/tap/sample/undo", {"step": 2, "kind": "right"})
        self.assertEqual(len(list((srv.data / "tap" / "tap_photos" / "step2" / "right").glob("*.jpg"))), 2)

    def test_config_is_checked(self):
        srv = self.start()
        code, st = srv.post("/api/tap/config", {"camera_label": "Desk cam", "crop": {"x": 0.3, "y": 0.2, "w": 0.3, "h": 0.4}})
        self.assertEqual((code, st["config"]["camera_label"], st["ready"]), (200, "Desk cam", True))
        self.assertEqual(srv.post("/api/tap/config", {"crop": {"x": 0.9, "y": 0.2, "w": 0.5, "h": 0.4}})[0], 400)

    # ---- the real hand guard ----
    def test_real_guard_lets_a_plain_table_through(self):
        sys.path.insert(0, str(ROOT / "app"))
        import tap_worker
        old = os.environ.pop("MUEKRU_TAP_FAKE_GUARD", None)
        try:
            try:
                tap_worker.load_guard()
            except Exception as e:
                self.skipTest(f"hand model not available here: {type(e).__name__}")
            self.assertEqual(tap_worker.guard(jpeg(size=256)), {"ok": True, "found": None})
        finally:
            if old is not None:
                os.environ["MUEKRU_TAP_FAKE_GUARD"] = old

    def test_model_answer_is_checked_strictly(self):
        sys.path.insert(0, str(ROOT / "app"))
        import tap_worker
        self.assertIsNone(tap_worker.clean({"result": "pass", "reason": "", "fix": {}}))
        self.assertIsNone(tap_worker.clean("right"))
        ok = tap_worker.clean({"result": "right", "reason": "Screw is flush.", "fix": {"th": "x", "my": "y", "en": "z"}})
        self.assertEqual(ok["fix"], {"th": "", "my": "", "en": ""})


if __name__ == "__main__":
    unittest.main()
