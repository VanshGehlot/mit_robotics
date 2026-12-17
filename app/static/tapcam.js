"use strict";
/* Camera helper for the teacher's tap. Loaded only when the server runs with --tap.
   The camera is opened on this laptop and never shown live or streamed anywhere:
   it is only used to take still photos of the square on the table. */
window.MueKruTapCam = (() => {
  const channel = ("BroadcastChannel" in window) ? new BroadcastChannel("muekru.tap") : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let stream = null, video = null, label = "";

  async function devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === "videoinput");
  }

  function close() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (video) video.remove();
    stream = null; video = null; label = "";
  }

  // Open the camera with this name (or the default one). Names are only visible
  // after the browser has allowed a camera once, so we open first, then switch.
  async function open(wanted) {
    if (stream && (!wanted || wanted === label)) return label;
    close();
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    let s = await navigator.mediaDevices.getUserMedia({ video: size, audio: false });
    if (wanted) {
      const want = (await devices()).find((d) => d.label === wanted);
      const cur = s.getVideoTracks()[0].getSettings().deviceId;
      if (want && want.deviceId !== cur) {
        s.getTracks().forEach((t) => t.stop());
        s = await navigator.mediaDevices.getUserMedia({ video: Object.assign({ deviceId: { exact: want.deviceId } }, size), audio: false });
      }
    }
    stream = s;
    label = s.getVideoTracks()[0].label || "";
    video = document.createElement("video");
    video.muted = true; video.playsInline = true;
    video.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
    document.body.appendChild(video);
    video.srcObject = s;
    await video.play();
    for (let i = 0; i < 40 && !video.videoWidth; i++) await sleep(50);
    if (!video.videoWidth) { close(); throw new Error("The camera gives no picture."); }
    s.getVideoTracks()[0].addEventListener("ended", close);  // unplugged
    return label;
  }

  function grab(crop) {
    const vw = video.videoWidth, vh = video.videoHeight;
    const c = crop || { x: 0, y: 0, w: 1, h: 1 };
    const sx = Math.round(c.x * vw), sy = Math.round(c.y * vh);
    const sw = Math.max(8, Math.round(c.w * vw)), sh = Math.max(8, Math.round(c.h * vh));
    const k = Math.min(1, 768 / Math.max(sw, sh));
    const cv = document.createElement("canvas");
    cv.width = Math.round(sw * k); cv.height = Math.round(sh * k);
    cv.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
    return cv;
  }

  // How sharp a photo is: the spread of a simple edge filter on a small grey copy.
  function sharpness(cv) {
    const w = 160, h = Math.max(8, Math.round(cv.height * 160 / cv.width));
    const s = document.createElement("canvas");
    s.width = w; s.height = h;
    const g = s.getContext("2d", { willReadFrequently: true });
    g.drawImage(cv, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const grey = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) grey[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    let sum = 0, sum2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - w] - grey[i + w];
      sum += v; sum2 += v * v; n++;
    }
    const mean = sum / n;
    return sum2 / n - mean * mean;
  }

  // Ask the table view to fade his hands out and light the square. It answers "lit".
  // With no table view open we carry on after a short wait.
  function light() {
    return new Promise((resolve) => {
      if (!channel) return resolve(false);
      let done = false;
      const on = (e) => { if (e.data && e.data.type === "lit" && !done) { done = true; channel.removeEventListener("message", on); resolve(true); } };
      channel.addEventListener("message", on);
      channel.postMessage({ type: "flash" });
      setTimeout(() => { if (!done) { done = true; channel.removeEventListener("message", on); resolve(false); } }, 320);
    });
  }
  function say(msg) { if (channel) channel.postMessage(msg); }

  // One photo of the square: light it, take 3, keep the sharpest, give his hands back.
  async function shot(crop) {
    if (!video) throw new Error("The camera is not open.");
    const t0 = performance.now();
    const lit = await light();
    try {
      if (lit) await sleep(230);  // let the camera settle on the new light
      let best = null, bestS = -1;
      for (let i = 0; i < 3; i++) {
        if (i) await sleep(70);
        const cv = grab(crop);
        const s = sharpness(cv);
        if (s > bestS) { best = cv; bestS = s; }
      }
      return { canvas: best, sharp: bestS, lit, ms: Math.round(performance.now() - t0) };
    } finally {
      say({ type: "done" });
    }
  }

  const jpeg = (cv) => cv.toDataURL("image/jpeg", 0.86);
  const blobUrl = (cv) => new Promise((r) => cv.toBlob((b) => r(b ? URL.createObjectURL(b) : ""), "image/jpeg", 0.86));

  return { devices, open, close, grab, shot, jpeg, blobUrl, say, isOpen: () => !!stream, label: () => label };
})();
