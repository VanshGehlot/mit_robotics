# MueKru: 3 minute demo script

One path, two moments. Everything else (onboarding, learner tests) only if a judge asks.
Start on stage: `./run.sh --stage --kiosk` (never `--rehearsal`; add `--simulated` only under option 3 below),
then `scripts/preflight.py` must say no STOP (under option 3 its consent STOP is expected).
Lines marked [only if] are true only once that condition holds. Until then use the fallback line.
Shift R resets to the start. S loads the saved run if the live pass fails.
Keys 1 to 6 work the same on every page: 1 Recording, 2 Review, 3 Learn, 4 Robot lab, 5 Worker, 6 Thanks.
A clicker works: Page Down follows 1 to 6 in order.

## The lock, in one line

The robot side opens only when all three are true: a learner passed the steps as they are now,
he said yes to robots, and his signed answers are entered at /onboard. If one is missing, it stays
locked and the screen says which. That is the rule working. Say so.

- A pass counts only for the steps it was earned on. Approve the final steps before the learner
  tests. If anyone edits a step after that, those passes stop opening the robot side (the count of
  people taught on screen 6 stays). Then save a new run on the new steps with Shift S.
- Rehearse on 8791. It runs in Simulated mode: a "Simulated consent" tag shows on every page, the
  download stays blocked, and a real "no" from him still wins. Never use it on stage.
- `--simulated-open` (for exploring the Robot lab, e.g. on 8790 before his answers) opens the robot
  side without a pass, tagged "Open in Simulated mode". It skips the main moment, so never rehearse
  the pitch on it and never use it on stage.
- On stage the lesson is steps 3 to 5 only (`--stage`), in Thai, Burmese or English. The screen says
  "Stage lesson, 3 steps". A stage pass opens the robot side for that run only. It never counts as
  a pass of the full lesson, and a full pass never opens the stage lesson.
- No points or skeleton anywhere before the robot lab opens. Learners only ever see his real hands.

## If his signed answers are not in by Friday 10:00

Vansh picks one before the session:
1. Live, with the robot side locked: "His signed answer isn't in yet, so robots get nothing.
   That's the rule working." Teach the lesson only if he has said yes to teaching people.
2. The practice backup video, introduced as a practice run with simulated consent.
3. Live in Simulated mode: `./run.sh --stage --simulated --kiosk`. Every page is tagged Simulated, and
   the no screen says only "Simulated on stage". Say it before the lesson: "His signed answers are
   not in yet, so the yes you will see is simulated. The rule and the lock are real." Simulated
   passes are never counted, and the download stays blocked.

Never present simulated consent as his.

## 0:00 to 0:20, the problem (screen 1)

"A skilled worker's hands hold years of know-how. Today that knowledge leaves with him,
or gets scraped into robot training data without him ever knowing.
MueKru turns one recording into two students: a person first, then a robot.
And the robot only learns if a person learned first, and if he says yes."

Point at the two switches: Teach people, Teach robots.

## 0:20 to 0:50, AI writes the lesson (screen 2, key 2)

[only if preflight has no STOP and every step is approved] "An AI model looked at frames from his
clip, two a second, and drafted the steps in seven languages. A person checked and approved every step."
Fallback: "These steps are a draft. A person approves each one before anyone learns from it."
Show one step in Thai. Do not say "verified" for any language a native speaker has not checked.

## 0:50 to 1:40, MOMENT 1: a person learns (screen 3, key 3)

Hand the parts to a volunteer. The stage lesson is steps 3 to 5. They pick Thai, Burmese or English
(L steps through them), Listen (P), slow motion (comma). Thai and English are read aloud. Burmese is
text only until someone records it. They see his real hands only, never a skeleton.
The trainer presses T as each step is done correctly. Last tick: "[Their name] passed the stage lesson."
We do not know who volunteers: use their name or "they".

## 1:40 to 2:20, the robot side opens (key 4, Robot lab)

"Only now does the robot side open, and only now do any hand points appear." Press O to orbit the 3D hands: "His real hand motion, estimated
in 3D from two cameras: 21 points per hand found in each view, then triangulated." Press R: "Each step becomes a training episode
for a humanoid hand, with a quality check. The data carries his consent with it."

## 2:20 to 2:45, MOMENT 2: the worker says no (key C)

"But it is his choice." Press C. The lab locks: "The worker said no. The robot side and
the export shut at once."
Pause two seconds. "The lesson for people still works. His no costs him nothing."
Press C again to bring it back.

## 2:45 to 3:00, close (key 6, Thanks, works on the Robot lab too)

His reaction video, then the count. "One recording. Two students. And the worker stays in charge."

## Optional: the live coach (only if Vansh decides to show it)

Start with `--coach` and the organisers' relay key, typed by Vansh in his own terminal (see "On stage" in
`the coach notes`). It needs the internet and goes through the organisers' relay, not encrypted, so it
is never the only way the moment works. On screen 3 press K. A Thai teammate reads the
sheet aloud; the learner says yes; "I agree, start". Keep the mic off on stage (it starts off under
`--stage`). The coach speaks on each step change and trainer tick. Say: "The coach is an realtime voice
model, through the organisers' relay. It needs the internet, and it never decides a pass. The trainer does." If it lags: Esc, "We'll
carry on without it."

## For judges and visitors: Start here and the guided tour

- `/static/start.html` ("Start here" in the top bar) shows the whole system on one page: who uses it, the six parts in order with live numbers, the tools around the lesson, and what is real today.
- "Take the guided tour" walks through the real app in 12 short parts, with the app in a frame next to plain notes. Arrow keys move, Esc leaves. `#tour-6` opens part 6.
- On the live app (8790) the tour never moves the shared screen unless you tick its box, and its Try it buttons are off, so it can never add a learner.
- For visitors (Q&A table, alumni dinner): `scripts/tour_copy.sh` starts a private rehearsal copy on 8817 and opens the page there. Everything works there, including Tick every step and Robots off. Ctrl C deletes the copy.

## Hard questions, short answers

- **Why would a worker record?** He earns a share each time his recording teaches (on screen as a
  mockup, the number is not decided), and his name goes on the lesson if he wants it.
- **Who pays?** Training centres and factories pay for lessons. Robot labs pay for licensed,
  consented hand data. The worker gets a share of both.
- **Is one 60 second clip useful for robots?** Alone, no. The point is the pipeline: consent,
  a person-tested lesson, 3D hand motion and quality-checked episodes, repeated across many workers.
- **Was a robot trained?** No. We map his hand motion to a 6-joint humanoid hand and export
  episodes. It has not been run on a real robot yet. Say this plainly.
- **Are the translations right?** They are AI drafts. A person approves each step in English, and every
  other language stays marked as a draft until a native speaker checks it.
- **Why these languages?** Thai for Thai learners. Burmese, Khmer and Lao because Thailand's main
  migrant worker agreements (MOUs) are with Myanmar, Cambodia and Laos (ILO review:
  https://www.ilo.org/publications/review-effectiveness-mous-managing-labour-migration-between-thailand-and).
  Vietnamese and Chinese show the lesson takes any language: each one is an AI draft that a native
  speaker checks. Do not claim Vietnam has an MOU or is a big migrant group; we have no source for that.
- **Is the AI coach judging the learner?** No. It only talks. The trainer ticks every step, and a pass
  is the trainer's ticks. The coach sees single still pictures of the hands, never his video.
- **Privacy?** The video stays on this laptop. Frames go to the AI model only after he agrees, and the
  app refuses to send without that answer recorded. Say "in writing" only once the signed form
  exists. Say "no faces, screens or documents" only once someone has watched the whole clip and
  ticked that check.
- **Where was it filmed?** Say what is true for this clip. Never say Thailand unless it was.
