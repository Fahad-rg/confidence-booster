# Templates

Each `.json` file in this folder is one reel template. The app lists every file here,
and the renderer re-reads the file on every render, so **edit, save, press READY**:
no restart or rebuild needed. Music files go in `assets/music/`.

The full type definition is in `shared/template.ts`.

## Top level

| Field | Meaning |
|---|---|
| `id`, `name`, `description` | Shown in the template picker. `id` must be unique. |
| `output` | `{ "width": 720, "height": 1280, "fps": 30 }`. 9:16 reel by default; use 1080x1920 for full HD (slower render) or 1080x1080 for square. |
| `record.seconds` | How long the booth records the person. |
| `record.cues` | Prompts shown on screen while recording: `[{ "at": 1.5, "text": "Turn to the side" }]`. |
| `music` | `file` (in assets/music), `bpm`, `start` (seconds into the track where the reel begins, put it on a beat), `volume`, `fadeIn`, `fadeOut`. |
| `mirror` | Flip footage like a selfie camera (default `true`). |
| `grade` | Colour grade for the whole reel (see below). |
| `finish` | `vignette` 0..1, `grain` 0..30, `letterbox` (bar height as a fraction, e.g. 0.06), `glow` 0..1 (soft-focus). |
| `segments` | The edit, in order. The reel is exactly the sum of the segment lengths. |

## Segments (the edit)

| Field | Meaning |
|---|---|
| `from` | Where in the recording to take footage from, in seconds. Negative counts from the end (`-1` = last second). The same `from` can be reused for repeated footage. |
| `beats` | Length in beats at the template BPM. Use this to keep every cut on the beat. |
| `seconds` | Length in seconds, if you're not using `beats`. |
| `speed` | `0.5` slow motion, `2` fast. Speed ramps = consecutive segments with stepping speeds. |
| `reverse` | Play the footage backwards. |
| `freeze` | Hold the frame at `from` for the whole segment. |
| `zoom` | `1.2` static zoom, or animated `{ "from": 1, "to": 1.3, "ease": "linear" / "in" / "out" / "inOut" }`. |
| `shake` | Camera shake 0..1. |
| `blur` | Motion blur, frames to blend (2-6). |
| `transition` | How this segment enters: `cut` (default), `flash` (white flash), `fadeBlack`, `zoomPunch` (punch-in zoom). |
| `fadeOut` | Fade to black at the end of the segment, seconds. |
| `dipOut` / `dipIn` | Quick darken before the cut / recover after it, seconds (`0.1` ≈ 3 frames). `dipDepth` 0..1 sets how dark (default 0.4). |
| `pulse` | Brightness flash inside a segment: `{ "at": 1.0, "strength": 0.12, "duration": 0.5 }`. |
| `blocks` | Solid bars on exact frames, e.g. strobe flashes: `[{ "frame": -2, "frames": 2, "region": "bottom", "size": 0.57, "opacity": 1, "color": "#F1F1DA" }]`. `frame` counts from the segment start; negative counts from its end. `region` is `top`, `bottom` or `full`. |
| `grade` | Preset name or `{ "preset": "bw", "contrast": 1.2, "saturation": 1.1, "brightness": 0.02, "gamma": 1 }`. |
| `text` | One or a list of `{ "content", "at", "duration", "position": "top"/"center"/"bottom", "y" (centre as fraction of height), "size" (fraction of width), "font": "Anton"/"Poppins"/"Space Grotesk", "color", "stroke" ("none" to disable), "glow", "animate": "pop"/"slide"/"fade"/"none", "echo": { "scale", "opacity", "grow" } }`. A title stays inside its segment (it is cut off at the segment's end). |
| `composite` | Person copies over a background still: `{ "background": "waterfall.jpg", "bgZoom": { "from": 1, "to": 1.15 }, "layout": "wide" / "single" / "diagonal" / "row" }`. Each copy is the head-and-shoulders area in a soft oval. |
| `decor` | Animated overlays: `roseRing`, `pinkRoseRing`, `marigoldRing`, `violetRing`, `pansyRing`, `roseBorder`, `violetBorder`, `marigoldBorder`, `petals`, `sparkles`, `hearts`. |
| `note` | Free text for humans, ignored by the renderer. |

Grade presets: `none`, `bw`, `cinematic` (teal/orange), `warm`, `cool`, `punchy`, `faded`, `dark`.

## Recreating a CapCut template (how pull-up.json was made)

1. Measure the cuts from the reference video at full frame rate (per-frame brightness and frame
   difference show every cut, dip and flash), then give each segment `seconds: frames / 30`.
2. Use the template's own soundtrack with `music.start: 0`. The cut times then match the song exactly,
   the same way CapCut's fixed clip slots do.
3. CapCut templates expect N separate clips. The booth records one continuous take, so each "clip" is a
   `from` time in the recording. `record.cues` prompt the person to change pose so those slices differ.
   Repeated clips reuse the same `from`.

## Beat sync in practice

1. Find the song's BPM and the time of the first strong beat (the drop) in seconds.
2. Set `music.bpm`, and set `music.start` so the reel starts on a beat.
3. Give every segment a length in `beats`. Cuts then land on beats automatically:
   with `start` = 0 and 120 BPM, segment boundaries fall at 0.5 s multiples of the track.
4. To make a cut hit the drop, make the beats before it add up to the drop's beat number.

## Testing a template without the camera

`npm run test:render -- <template-id>` renders a synthetic test clip through the template
and writes `output/test-<id>.mp4`.
