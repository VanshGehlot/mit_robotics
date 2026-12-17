# Saved results for the sample videos (local only, never publish)

One folder per sample video in `../samples.json` (matched by the file's SHA-256).
When a recording is made from a sample and kept whole, MueKru loads these at once
instead of running ffmpeg, MediaPipe or the AI:

- `poster.jpg`: the poster frame (net flower is cropped to leave out a printed T-shirt).
- `hands.json`, `hands_right.json`: MediaPipe Hand Landmarker, run earlier on this laptop
  on the left and right eye of the stereo recording.
- `hands3d.json`, `robot.json`: 3D hand points triangulated with the rig's calibration,
  and the two finger gripper path made from them.
- `hands_cutout.mp4`, `hands_cutout.json`: his hands cut out on black for the table view.
- `source/`: the rig calibration and the sample's published metadata.
- `tts/`: the macOS computer voice reading every step in every language this Mac can
  speak (Thai, Vietnamese, Chinese, Hindi, Bengali, Indonesian, Malay, Japanese, Korean,
  English), named exactly as the server names them, so Listen plays at once. Made with
  /tmp/muekru_prebake/voices.py. Burmese, Khmer, Lao, Nepali and Filipino have no voice here.
- `labels.json`: the saved draft. Steps and times come from the sample's published,
  model-assisted annotations (see each file's `draft_note`). Thai and Burmese were written
  in MueKru; Khmer, Lao, Vietnamese, Chinese, Hindi, Bengali, Nepali, Indonesian, Malay,
  Filipino, Japanese and Korean are AI drafts written 17 Dec 2026. Every translation is a
  draft until a native speaker checks it. No frame was sent anywhere to make these.

Built from the 4 sample recordings in data/recordings with a one-off script
(/tmp/muekru_prebake/build.py, translations in /tmp/muekru_prebake/tr.tsv).
