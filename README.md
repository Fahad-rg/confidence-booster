# Confidence Booster

A camera booth that turns a few seconds of webcam footage into a beat-synced cinematic reel,
automatically. Press **READY** once and it loops:

**READY → get in frame (3-2-1) → RECORD → RENDER → ⭐ RATING (random 2–5 stars) → COUNTDOWN →
the 90s Wedding reel plays "by mistake" → "SORRY SORRY!" → the real Pull Up reel → next take in 5 → …**

Both reels come from the same take: the joke reel renders first, the real one renders while the joke plays.
The template ids are set at the top of `src/App.tsx` (`MAIN_TEMPLATE`, `MISTAKE_TEMPLATE`). Delete
`templates/90s-wedding.json` to skip the joke.

Built with React + Vite + TypeScript. Rendering uses FFmpeg, run locally by a small API that
lives inside the Vite dev server, so a single command runs everything. No accounts, database or cloud services.

## Run it

Requirements: **Node.js 22 LTS** (20.19+ also works), Chrome or Edge, a webcam.

```bash
npm install      # also downloads a bundled FFmpeg binary for your OS
npm run dev      # then open http://localhost:5173
```

Allow camera access, pick a template, press READY (or Space). `F` toggles fullscreen and `Esc` stops the loop.
Every finished reel is also saved in `output/`.

> The camera only works on `http://localhost` (or HTTPS). Opening the app from another device
> via a LAN IP will be blocked by the browser.

## Project layout

```
templates/          Reel templates as JSON (edit while the app runs) + README with the schema
assets/music/       Template music
public/fonts/       Anton + Space Grotesk (OFL), used by the UI and burned-in titles
shared/template.ts  Template schema shared by browser and renderer
server/plugin.ts    Local API: /api/templates, /api/render (upload, progress, MP4)
server/render.ts    FFmpeg render engine (normalise → per-segment effects → join + titles + music)
server/textOverlay.ts  Draws titles to transparent PNGs (no drawtext dependency)
src/App.tsx         The single-screen booth state machine
src/lib/            Camera/MediaRecorder helpers and API client
scripts/            Offline render test, end-to-end browser test
```

## How rendering works

1. The browser records the camera with MediaRecorder (WebM) for `record.seconds` and uploads it.
2. Pass 1: FFmpeg converts the clip to a constant 30 fps, mirrored, cropped 9:16 clip.
3. Pass 2: each template segment is rendered as its own small FFmpeg job, with timing, speed,
   reverse, freeze, zoom, shake, blur, grade and transition. Lengths are counted in frames, so cuts never drift off the beat.
4. Pass 3: the segments are joined, then finish (grade, vignette, grain), titles and music are added, and the result is encoded to H.264/AAC MP4.
5. The browser polls progress, then plays the MP4 with sound inside the app.

## Tests

```bash
npm run test:render            # render the Pull Up template from a synthetic clip → output/test-pull-up.mp4
npm run test:e2e               # needs `npm run dev` running; drives Chrome with a fake webcam through the full loop
npm run test:recovery          # simulates a lost camera / refused recorder and checks the booth recovers
```

`test:e2e` uses your installed Google Chrome. Set `CHROME_PATH` to use another Chromium browser, or `HEADED=1` to watch it.

## Troubleshooting

- **"Could not start ffmpeg"**: rerun `npm install`, or install FFmpeg yourself and set `FFMPEG_PATH`.
- **Camera blocked**: click the camera icon in the address bar, allow access, then press Retry.
- **Black camera / "error starting the MediaRecorder"**: another app or tab has taken the webcam
  (on Windows only one app can use it at a time). The booth now reconnects by itself before each take.
  If it still fails, close Teams/Zoom/Windows Camera, extra tabs and any editor browser preview, then press Retry.
- **Reel doesn't autoplay with sound**: the browser wants one click first. A "Tap to play" button appears. Pressing READY normally counts as that click.
- **Slow renders**: renders use up to 3 parallel FFmpeg jobs. Keep `output` at 720x1280 for speed.

## Templates included

- **90s Wedding** (`templates/90s-wedding.json`): a recreation of the CapCut template "90s wedding movies":
  soft-oval copies of the person (one, three in a diagonal stack, three in a row) over a waterfall, with
  rose, marigold, violet and pansy wreaths, petals, sparkles, hearts and a soft-focus glow. The flowers are drawn by
  `server/decor.ts`. The background (`assets/backgrounds/waterfall.jpg`) and song were taken from the reference video:
  fine for a private demo, but don't publish them.
- **Pull Up** (`templates/pull-up.json`): a recreation of the CapCut template "💸Pull Up". It has
  20 clips at the reference's exact frame timings, dip-to-dark cuts, cream strobe blocks and an echo "PULL UP" title, in 3:4.
  Its soundtrack `assets/music/pull-up.m4a` was taken from the reference video. That's fine for a private demo, but don't publish reels with it
  unless you have the rights to the song.

## Next steps

- Subject cut-out / background swap: MediaPipe Selfie Segmentation in the browser, producing a mask video for the renderer.
