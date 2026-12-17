"use strict";
/* Episode grading, shared by the Robot lab (lab.js) and the Thanks screen
   (app.js), so both always show the same numbers. One lesson step is one
   episode. A hand is "active" in a step when it is measured in 3D in at least
   30% of the step's frames. The episode is training ready when every active
   hand is measured in at least 85% of the frames with a median stereo
   reprojection error of 4 px or less. Otherwise it needs review. */
window.MueKruEpisodes = (() => {
  const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

  function verdict(per) {
    const active = ["left", "right"].filter((sd) => per[sd].coverage >= 0.3);
    const problems = [];
    for (const sd of active) {
      if (per[sd].coverage < 0.85) problems.push(`${sd} hand seen in ${Math.round(per[sd].coverage * 100)}%`);
      if (per[sd].err != null && per[sd].err > 4) problems.push(`${sd} error ${per[sd].err.toFixed(1)} px`);
    }
    if (!active.length) problems.push("no hand measured");
    return { active, ready: problems.length === 0, problems };
  }

  // handAt(side, frame) -> { reproj } or null when that hand has no 3D there
  function grade(steps, fps, N, handAt) {
    return steps.map((s, i) => {
      const f0 = Math.max(0, Math.round(s.start * fps)), f1 = Math.min(N, Math.round(s.end * fps));
      const n = Math.max(1, f1 - f0);
      const per = {};
      for (const side of ["left", "right"]) {
        let got = 0; const errs = [];
        for (let f = f0; f < f1; f++) {
          const h = handAt(side, f);
          if (!h) continue;
          got++; if (h.reproj != null) errs.push(h.reproj);
        }
        per[side] = { coverage: got / n, err: median(errs) };
      }
      return Object.assign({ index: i, step: s, f0, f1, per }, verdict(per));
    });
  }

  return { median, verdict, grade };
})();
