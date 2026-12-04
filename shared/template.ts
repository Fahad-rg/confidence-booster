/**
 * Template schema shared by the browser app and the render server.
 * Templates live as JSON files in /templates and are re-read on every render,
 * so they can be edited or added without rebuilding or restarting the app.
 * See templates/README.md for a field-by-field guide.
 */

export type GradePreset =
  | 'none'
  | 'bw'
  | 'cinematic'
  | 'warm'
  | 'cool'
  | 'punchy'
  | 'faded'
  | 'dark'

export interface Grade {
  preset?: GradePreset
  /** eq overrides (1 = unchanged for contrast/saturation/gamma, 0 = unchanged for brightness) */
  contrast?: number
  saturation?: number
  brightness?: number
  gamma?: number
}

export type Transition = 'cut' | 'flash' | 'fadeBlack' | 'zoomPunch'
export type Ease = 'linear' | 'in' | 'out' | 'inOut'

export interface Zoom {
  from: number
  to: number
  ease?: Ease
}

export interface TextOverlay {
  content: string
  /** registered font family: "Anton" (default), "Poppins" (extra bold), "Space Grotesk" */
  font?: string
  /** vertical centre as a fraction of height; overrides position */
  y?: number
  /** seconds after the segment starts (default 0) */
  at?: number
  /** seconds on screen (default: rest of segment) */
  duration?: number
  position?: 'top' | 'center' | 'bottom'
  /** font size as a fraction of video width (default 0.13) */
  size?: number
  color?: string
  /** outline colour; set to "none" to disable */
  stroke?: string
  /** glow colour behind the text; omit for none */
  glow?: string
  /** fade/slide/pop also fade in and out; none = hard on/off */
  animate?: 'fade' | 'slide' | 'pop' | 'none'
  /** faint, larger copy behind the text that keeps growing (CapCut "echo" title) */
  echo?: { scale?: number; opacity?: number; grow?: number }
}

/** A solid bar drawn over some frames of a segment (strobe / light-block transitions). */
export interface Block {
  /** first frame within the segment; negative counts from the end (-1 = last frame) */
  frame: number
  /** how many frames it stays (default 1) */
  frames?: number
  region: 'top' | 'bottom' | 'full'
  /** fraction of the height covered (default 0.5) */
  size?: number
  opacity?: number
  color?: string
}

export interface Segment {
  /** where to take footage from in the recording, seconds. Negative = from the end. */
  from: number
  /** output length in beats (preferred, keeps cuts on the beat) */
  beats?: number
  /** output length in seconds (used when beats is not given) */
  seconds?: number
  /** playback speed: 0.5 = slow motion, 2 = fast */
  speed?: number
  reverse?: boolean
  /** hold the single frame at `from` for the whole segment */
  freeze?: boolean
  /** number = static zoom, object = animated zoom */
  zoom?: number | Zoom
  /** camera shake intensity 0..1 */
  shake?: number
  /** motion blur strength in frames (2-6 is sensible) */
  blur?: number
  /** how this segment enters */
  transition?: Transition
  /** fade to black at the end of this segment, seconds */
  fadeOut?: number
  /** darken over the last N seconds before the cut (quick dip, not full black) */
  dipOut?: number
  /** recover from dark over the first N seconds */
  dipIn?: number
  /** how dark a dip gets, 0..1 (default 0.4) */
  dipDepth?: number
  /** brightness flash at `at` seconds into the segment, decaying over `duration` */
  pulse?: { at: number; strength?: number; duration?: number }
  /** solid bars over specific frames, e.g. cream strobe blocks */
  blocks?: Block[]
  grade?: GradePreset | Grade
  text?: TextOverlay | TextOverlay[]
  /** person copies (soft oval cut-outs) over a background image, 90s-wedding style */
  composite?: Composite
  /** animated flower / sparkle overlays drawn by the renderer */
  decor?: DecorItem[]
  /** free-form label, ignored by the renderer */
  note?: string
}

export type DecorItem =
  | 'roseRing'
  | 'pinkRoseRing'
  | 'marigoldRing'
  | 'violetRing'
  | 'pansyRing'
  | 'roseBorder'
  | 'violetBorder'
  | 'marigoldBorder'
  | 'petals'
  | 'sparkles'
  | 'hearts'

export interface Composite {
  /** image in assets/backgrounds */
  background: string
  /** Ken Burns zoom on the background */
  bgZoom?: number | Zoom
  /** where the person copies go: wide = one small, single = one big, diagonal = 3 stacked, row = 3 side by side */
  layout: 'wide' | 'single' | 'diagonal' | 'row'
}

export interface Template {
  id: string
  name: string
  description?: string
  /** final video size; 720x1280 = 9:16 reel */
  output: { width: number; height: number; fps: number }
  record: {
    /** how long the booth records the person */
    seconds: number
    /** prompts shown to the person while recording */
    cues?: { at: number; text: string }[]
  }
  music: {
    /** file in assets/music */
    file: string
    bpm: number
    /** seconds into the music file where the reel starts (put this on a beat) */
    start: number
    volume?: number
    fadeIn?: number
    fadeOut?: number
  }
  /** mirror the footage like a selfie camera (default true) */
  mirror?: boolean
  /** grade applied to the whole reel after per-segment grades */
  grade?: GradePreset | Grade
  finish?: {
    /** 0..1 vignette strength */
    vignette?: number
    /** 0..30 film grain */
    grain?: number
    /** black bars, fraction of height for each bar (e.g. 0.06) */
    letterbox?: number
    /** soft-focus dreamy glow 0..1 */
    glow?: number
  }
  segments: Segment[]
}

export interface TemplateSummary {
  id: string
  name: string
  description?: string
  output: Template['output']
  record: Template['record']
  bpm: number
  mirror: boolean
  /** length of the finished reel in seconds */
  duration: number
  segmentCount: number
}

export function segmentSeconds(seg: Segment, bpm: number): number {
  if (seg.beats != null) return (seg.beats * 60) / bpm
  if (seg.seconds != null) return seg.seconds
  return 60 / bpm
}

export function templateDuration(t: Template): number {
  return t.segments.reduce((sum, s) => sum + segmentSeconds(s, t.music.bpm), 0)
}

export type RenderState = 'queued' | 'rendering' | 'done' | 'error'

export interface RenderStatus {
  id: string
  state: RenderState
  /** 0..1 */
  progress: number
  stage?: string
  error?: string
  /** milliseconds the render took */
  elapsedMs?: number
  /** saved file name in /output */
  outputFile?: string
}
