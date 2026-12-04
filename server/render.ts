import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import path from 'node:path'
import type { Composite, Ease, Grade, GradePreset, Segment, Template } from '../shared/template.ts'
import { segmentSeconds, templateDuration } from '../shared/template.ts'
import { runFfmpeg } from './ffmpeg.ts'
import { renderDecorSequence, renderPersonMask } from './decor.ts'
import { renderTextSequence, type TextSequence } from './textOverlay.ts'

/*
 * Two-pass render:
 *   pass 1  normalise the browser recording (any codec / variable frame rate)
 *           into a constant-fps, mirrored, cropped clip at the template's size
 *   pass 2  build every segment from that clip (trim, speed, freeze, zoom, shake,
 *           grade, transitions), concatenate, add finish + text + music, encode MP4
 */

export interface RenderJob {
  root: string
  jobDir: string
  inputPath: string
  outputPath: string
  template: Template
  /** what the browser says it recorded; pass 1 measures the real value */
  recordedSeconds?: number
  onProgress?: (fraction: number, stage: string) => void
}

const GRADE_PRESETS: Record<GradePreset, string> = {
  none: '',
  bw: 'hue=s=0,eq=contrast=1.25:brightness=0.02',
  cinematic: 'eq=contrast=1.12:saturation=0.9:gamma=0.96,colorbalance=rs=-0.06:bs=0.08:rh=0.08:bh=-0.06',
  warm: 'colorbalance=rm=0.08:gm=0.02:bm=-0.08,eq=saturation=1.1',
  cool: 'colorbalance=rm=-0.05:bm=0.09,eq=saturation=0.95',
  punchy: 'eq=contrast=1.2:saturation=1.35',
  faded: 'eq=contrast=0.86:brightness=0.04:saturation=0.8',
  dark: 'eq=brightness=-0.06:contrast=1.3:saturation=0.9',
}

function gradeFilter(g: GradePreset | Grade | undefined): string[] {
  if (!g) return []
  const grade: Grade = typeof g === 'string' ? { preset: g } : g
  const out: string[] = []
  const preset = grade.preset ? GRADE_PRESETS[grade.preset] : ''
  if (grade.preset && preset === undefined) throw new Error(`Unknown grade preset "${grade.preset}"`)
  if (preset) out.push(preset)
  const eq: string[] = []
  if (grade.contrast != null) eq.push(`contrast=${grade.contrast}`)
  if (grade.saturation != null) eq.push(`saturation=${grade.saturation}`)
  if (grade.brightness != null) eq.push(`brightness=${grade.brightness}`)
  if (grade.gamma != null) eq.push(`gamma=${grade.gamma}`)
  if (eq.length) out.push(`eq=${eq.join(':')}`)
  return out
}

function easeExpr(ease: Ease | undefined, p: string): string {
  switch (ease ?? 'out') {
    case 'linear':
      return p
    case 'in':
      return `(${p})*(${p})`
    case 'out':
      return `(1-(1-${p})*(1-${p}))`
    case 'inOut':
      return `if(lt(${p},0.5),2*(${p})*(${p}),1-pow(-2*(${p})+2,2)/2)`
  }
}

const n = (v: number) => Number(v.toFixed(4)).toString()

interface PlannedSegment {
  seg: Segment
  index: number
  start: number // reel time
  duration: number
  frames: number
  srcStart: number
  srcNeed: number
}

export function planSegments(t: Template, recordedSeconds: number): PlannedSegment[] {
  const fps = t.output.fps
  let cursor = 0
  let frameCursor = 0
  return t.segments.map((seg, index) => {
    const duration = segmentSeconds(seg, t.music.bpm)
    // frames are allocated cumulatively so rounding never drifts off the beat
    const endFrame = Math.round((cursor + duration) * fps)
    const frames = Math.max(1, endFrame - frameCursor)
    const speed = seg.speed && seg.speed > 0 ? seg.speed : 1
    const srcNeed = seg.freeze ? 0 : (frames / fps) * speed
    let srcStart = seg.from < 0 ? recordedSeconds + seg.from : seg.from
    srcStart = Math.max(0, Math.min(srcStart, recordedSeconds - srcNeed - 0.05))
    if (seg.freeze) srcStart = Math.min(srcStart, Math.max(0, recordedSeconds - 0.1))
    const planned = { seg, index, start: frameCursor / fps, duration: frames / fps, frames, srcStart, srcNeed }
    cursor += duration
    frameCursor = endFrame
    return planned
  })
}

/** The per-segment filter chain: source timing, then zoom/shake/blur, grade and transitions. */
function segmentFilter(
  p: PlannedSegment,
  W: number,
  H: number,
  FPS: number,
  simple = false,
  part: 'all' | 'timing' | 'effects' = 'all',
): string {
  const { seg, frames } = p
  const speed = seg.speed && seg.speed > 0 ? seg.speed : 1
  const f: string[] = []
  if (part === 'effects') {
    // effects only: the frames already have exact timing
  } else if (seg.freeze) {
    // input is the frozen frame as a looping still image (-loop 1), the most portable way across ffmpeg versions
    f.push(`fps=${FPS}`)
  } else {
    f.push('setpts=PTS-STARTPTS')
    if (seg.reverse) f.push(`trim=duration=${n(p.srcNeed)}`, 'reverse', 'setpts=PTS-STARTPTS')
    if (speed !== 1) f.push(`setpts=PTS/${n(speed)}`)
    f.push(`fps=${FPS}`, `tpad=stop_mode=clone:stop=${frames}`)
  }
  // cloned frames carry unreliable timestamps, so rebuild them from the frame number
  if (part !== 'effects') f.push(`trim=end_frame=${frames}`, `setpts=N/${FPS}/TB`)
  if (part === 'timing') return f.join(',')

  // animated zoom and the zoom-punch transition share one zoompan
  // simple = fallback after a failed/stalled attempt: skip the heavy motion effects
  const punch = !simple && seg.transition === 'zoomPunch'
  const z = simple && seg.zoom != null && typeof seg.zoom === 'object' ? Math.max(1, seg.zoom.from) : seg.zoom
  if ((z != null && typeof z === 'object') || punch) {
    const zf = typeof z === 'object' && z ? z : { from: typeof z === 'number' ? z : 1, to: typeof z === 'number' ? z : 1 }
    const P = frames > 1 ? `min(1,on/${frames - 1})` : '1'
    let expr = `${n(zf.from)}+(${n(zf.to - zf.from)})*${easeExpr(zf.ease, P)}`
    if (punch) expr = `(${expr})*(1+0.35*pow(max(0,1-on/${n(0.22 * FPS)}),2))`
    f.push(
      `scale=${W * 2}:${H * 2}:flags=bicubic`,
      `zoompan=z='max(1,${expr})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${FPS}`,
      'setpts=PTS-STARTPTS',
    )
  } else if (typeof z === 'number' && z > 1) {
    f.push(`crop=iw/${n(z)}:ih/${n(z)}`, `scale=${W}:${H}:flags=bicubic`)
  }
  if (!simple && seg.shake && seg.shake > 0) {
    const s = n(Math.min(1, seg.shake))
    f.push(
      `crop=w=iw*0.9:h=ih*0.9:x='(iw-ow)/2*(1+${s}*(0.7*sin(t*41)+0.3*sin(t*67)))':y='(ih-oh)/2*(1+${s}*(0.7*cos(t*37)+0.3*sin(t*53)))'`,
      `scale=${W}:${H}:flags=bicubic`,
    )
  }
  if (!simple && seg.blur && seg.blur > 1) f.push(`tmix=frames=${Math.round(seg.blur)}`)
  f.push(...gradeFilter(seg.grade))
  // dips + pulse: per-frame multiply (contrast k + brightness (k-1)/2) and additive flash
  const fr = (sec: number) => Math.max(1, Math.round(sec * FPS))
  const rTerms: string[] = []
  if (seg.dipOut && seg.dipOut > 0) {
    const k = Math.min(frames - 1, fr(seg.dipOut))
    rTerms.push(`clip((n-${frames - 1 - k})/${k},0,1)`)
  }
  if (seg.dipIn && seg.dipIn > 0) {
    const j = fr(seg.dipIn)
    rTerms.push(`clip((${j}-n)/${j + 1},0,1)`)
  }
  const pulse = seg.pulse
    ? `${n(seg.pulse.strength ?? 0.12)}*gte(t,${n(seg.pulse.at)})*max(0,1-(t-${n(seg.pulse.at)})/${n(seg.pulse.duration ?? 0.5)})`
    : ''
  if (rTerms.length || pulse) {
    const dep = n(Math.min(1, Math.max(0, seg.dipDepth ?? 0.4)))
    const R = rTerms.length ? (rTerms.length === 1 ? rTerms[0] : `max(${rTerms.join(',')})`) : '0'
    f.push(`eq=eval=frame:contrast='1-${dep}*${R}':brightness='-${dep}*${R}/2${pulse ? `+${pulse}` : ''}'`)
  }
  if (seg.transition === 'flash') f.push(`fade=t=in:st=0:d=${n(Math.min(0.15, p.duration))}:color=white`)
  if (seg.transition === 'fadeBlack') f.push(`fade=t=in:st=0:d=${n(Math.min(0.3, p.duration))}`)
  if (seg.fadeOut && seg.fadeOut > 0) {
    const d = Math.min(seg.fadeOut, p.duration)
    f.push(`fade=t=out:st=${n(p.duration - d)}:d=${n(d)}`)
  }
  for (const b of seg.blocks ?? []) {
    const first = b.frame < 0 ? frames + b.frame : b.frame
    const last = first + Math.max(1, b.frames ?? 1) - 1
    const size = n(Math.min(1, Math.max(0, b.size ?? 0.5)))
    const y = b.region === 'bottom' ? `ih*(1-${size})` : '0'
    const h = b.region === 'full' ? 'ih' : `ih*${size}`
    const color = (b.color ?? '#F1F1DA').replace('#', '0x')
    f.push(`drawbox=x=0:y=${y}:w=iw:h=${h}:color=${color}@${n(b.opacity ?? 1)}:t=fill:enable='between(n,${first},${last})'`)
  }
  f.push(`fps=${FPS}`, 'format=yuv420p', 'setsar=1')
  return f.join(',')
}

/** Where the person copies go, back to front: centre (fractions of the frame) and width (fraction of width). */
const LAYOUTS: Record<Composite['layout'], { cx: number; cy: number; s: number }[]> = {
  wide: [{ cx: 0.5, cy: 0.49, s: 0.36 }],
  single: [{ cx: 0.5, cy: 0.47, s: 0.7 }],
  diagonal: [
    { cx: 0.32, cy: 0.3, s: 0.5 },
    { cx: 0.52, cy: 0.45, s: 0.55 },
    { cx: 0.7, cy: 0.62, s: 0.6 },
  ],
  row: [
    { cx: 0.2, cy: 0.53, s: 0.46 },
    { cx: 0.8, cy: 0.53, s: 0.46 },
    { cx: 0.5, cy: 0.51, s: 0.5 },
  ],
}
/** wreath position for each layout (fractions of the frame; r = radius / width) */
const RING_AT: Record<Composite['layout'], { x: number; y: number; r: number }> = {
  wide: { x: 0.5, y: 0.47, r: 0.3 },
  single: { x: 0.5, y: 0.38, r: 0.44 },
  diagonal: { x: 0.5, y: 0.44, r: 0.5 },
  row: { x: 0.5, y: 0.47, r: 0.52 },
}
/** part of the 9:16 frame that holds the person (head + upper body) */
const PERSON = { x: 0.1, y: 0.06, w: 0.8, h: 0.7 }
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2)

/** person copies over a background still: returns graph lines ending in [outLabel] */
function compositeGraph(
  p: PlannedSegment,
  c: Composite,
  W: number,
  H: number,
  FPS: number,
  srcLabel: string,
  bgIdx: number,
  maskIdx: number,
  outLabel: string,
): string[] {
  const g: string[] = []
  const copies = LAYOUTS[c.layout] ?? LAYOUTS.single
  const K = copies.length
  const z = c.bgZoom
  const bg: string[] = [`setpts=N/${FPS}/TB`]
  // the background still is pre-scaled to W x H once per render (see prepareBackground)
  if (z != null && typeof z === 'object') {
    const P = p.frames > 1 ? `min(1,on/${p.frames - 1})` : '1'
    bg.push(
      `zoompan=z='max(1,${n(z.from)}+(${n(z.to - z.from)})*${easeExpr(z.ease, P)})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${FPS}`,
    )
  } else {
    const zz = typeof z === 'number' && z > 1 ? z : 1
    if (zz > 1) bg.push(`crop=iw/${n(zz)}:ih/${n(zz)}`, `scale=${W}:${H}`)
  }
  bg.push(`trim=end_frame=${p.frames}`, `setpts=N/${FPS}/TB`, 'format=yuv420p')
  g.push(`[${bgIdx}:v]${bg.join(',')}[bg]`)
  g.push(`[${srcLabel}]split=${K}${copies.map((_, i) => `[s${i}]`).join('')}`)
  g.push(`[${maskIdx}:v]format=gray,setpts=N/${FPS}/TB,trim=end_frame=${p.frames},split=${K}${copies.map((_, i) => `[m${i}]`).join('')}`)
  let cur = 'bg'
  copies.forEach((cp, i) => {
    const cw = even(cp.s * W)
    const ch = even((cw * (PERSON.h * H)) / (PERSON.w * W))
    const x = Math.round(cp.cx * W - cw / 2)
    const y = Math.round(cp.cy * H - ch / 2)
    g.push(`[s${i}]crop=iw*${PERSON.w}:ih*${PERSON.h}:iw*${PERSON.x}:ih*${PERSON.y},scale=${cw}:${ch},format=rgba[p${i}]`)
    g.push(`[m${i}]scale=${cw}:${ch},format=gray[mm${i}]`)
    g.push(`[p${i}][mm${i}]alphamerge[a${i}]`)
    const next = i === K - 1 ? outLabel : `c${i}`
    g.push(`[${cur}][a${i}]overlay=x=${x}:y=${y}:format=auto[${next}]`)
    cur = next
  })
  return g
}

export async function renderReel(job: RenderJob): Promise<{ duration: number }> {
  const { template: t, jobDir, root } = job
  const { width: W, height: H, fps: FPS } = t.output
  const report = job.onProgress ?? (() => {})
  if (!t.segments.length) throw new Error('Template has no segments')

  const musicPath = path.join(root, 'assets/music', t.music.file)
  if (!existsSync(musicPath)) throw new Error(`Music file not found: assets/music/${t.music.file}`)

  const t0 = Date.now()
  const lap = (label: string) => console.log(`[render] ${t.id}: ${label} at ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  // ---------- pass 1: normalise ----------
  report(0.02, 'Prepping footage')
  const norm = path.join(jobDir, 'norm.mp4')
  const mirror = t.mirror !== false
  const normVf = [
    'setpts=PTS-STARTPTS',
    `fps=${FPS}`,
    `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic`,
    `crop=${W}:${H}`,
    'setsar=1',
    ...(mirror ? ['hflip'] : []),
    'format=yuv420p',
  ].join(',')
  const est = job.recordedSeconds ?? t.record.seconds
  const p1 = await runFfmpeg(
    ['-i', job.inputPath, '-an', '-vf', normVf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-g', String(FPS / 2), norm],
    { totalSeconds: est, stallMs: 45000, onProgress: (f) => report(0.02 + f * 0.18, 'Prepping footage') },
  )
  const recorded = p1.outSeconds > 0.3 ? p1.outSeconds : est

  lap('footage normalised')
  const planned = planSegments(t, recorded)
  const total = planned.reduce((s, p) => s + p.duration, 0)

  // ---------- titles: PNG sequences spanning their whole segment ----------
  // (an overlay input that ends mid-stream makes ffmpeg drop frames at random, so every title
  //  sequence has exactly one frame per segment frame and is composited inside that segment's job)
  const segTexts = new Map<number, TextSequence[]>()
  for (const p of planned) {
    const list = p.seg.text ? (Array.isArray(p.seg.text) ? p.seg.text : [p.seg.text]) : []
    for (const [k, text] of list.entries()) {
      const startFrame = Math.round((text.at ?? 0) * FPS)
      const lenFrames = Math.min(p.frames - startFrame, Math.round((text.duration ?? p.duration) * FPS))
      if (lenFrames < 1) continue
      const seq = await renderTextSequence(root, text, W, H, FPS, p.frames, startFrame, lenFrames, path.join(jobDir, `text${p.index}_${k}`))
      segTexts.set(p.index, [...(segTexts.get(p.index) ?? []), seq])
    }
  }

  // ---------- person mask + backgrounds scaled to the output size (once per render) ----------
  const maskPath = path.join(jobDir, 'mask.png')
  if (planned.some((p) => p.seg.composite)) await renderPersonMask(288, 448, maskPath)
  const bgReady = new Map<string, string>()
  for (const p of planned) {
    const bgFile = p.seg.composite?.background
    if (!bgFile || bgReady.has(bgFile)) continue
    const src = path.join(root, 'assets/backgrounds', bgFile)
    if (!existsSync(src)) throw new Error(`Background not found: assets/backgrounds/${bgFile}`)
    const out = path.join(jobDir, `bg-${bgReady.size}.png`)
    await runFfmpeg(['-i', src, '-vf', `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`, '-frames:v', '1', '-update', '1', out])
    bgReady.set(bgFile, out)
  }

  lap('titles drawn')
  // ---------- pass 2: one small ffmpeg job per segment ----------
  // (one giant graph decodes every input at once and needs GBs of RAM; this stays ~200 MB)
  report(0.22, 'Cutting to the beat')
  const segFiles = planned.map((p) => path.join(jobDir, `seg${String(p.index).padStart(3, '0')}.mp4`))
  let doneFrames = 0
  const totalFrames = planned.reduce((s, p) => s + p.frames, 0)
  const encodeSeg = ['-threads', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-r', String(FPS)]
  const runSegment = async (p: PlannedSegment) => {
    let inArgs: string[]
    if (p.seg.freeze) {
      const still = path.join(jobDir, `still${p.index}.png`)
      await runFfmpeg(['-ss', n(p.srcStart), '-i', norm, '-frames:v', '1', '-update', '1', still])
      if (!existsSync(still)) await runFfmpeg(['-i', norm, '-frames:v', '1', '-update', '1', still])
      inArgs = ['-loop', '1', '-framerate', String(FPS), '-t', n(p.duration + 0.5), '-i', still]
    } else {
      inArgs = ['-ss', n(p.srcStart), '-t', n(p.srcNeed + 0.3), '-i', norm]
    }
    const titles = segTexts.get(p.index) ?? []
    const comp = p.seg.composite
    // decor is drawn here, per segment, so it overlaps with other segments' ffmpeg jobs
    const decor = p.seg.decor?.length
      ? await renderDecorSequence(p.seg.decor, W, H, FPS, p.frames, path.join(jobDir, `decor${p.index}`), p.index * 101 + 7, RING_AT[comp?.layout ?? 'single'])
      : undefined
    let idx = 1
    const bgIdx = comp ? idx++ : -1
    const maskIdx = comp ? idx++ : -1
    const decorIdx = decor ? idx++ : -1
    const titleIdx = idx
    const still = (file: string) => ['-loop', '1', '-framerate', String(FPS), '-t', n(p.duration + 0.5), '-i', file]
    if (comp) inArgs.push(...still(bgReady.get(comp.background)!), ...still(maskPath))
    if (decor) inArgs.push('-framerate', String(FPS), '-start_number', '0', '-i', decor)
    for (const tx of titles) inArgs.push('-framerate', String(FPS), '-start_number', '0', '-i', tx.pattern)
    const attempt = (simple: boolean) => {
      const g: string[] = []
      if (comp && !simple) {
        g.push(`[0:v]${segmentFilter(p, W, H, FPS, simple, 'timing')}[src]`)
        g.push(...compositeGraph(p, comp, W, H, FPS, 'src', bgIdx, maskIdx, 'comp'))
        g.push(`[comp]${segmentFilter(p, W, H, FPS, simple, 'effects')}[e0]`)
      } else {
        g.push(`[0:v]${segmentFilter(p, W, H, FPS, simple)}[e0]`)
      }
      let cur = 'e0'
      if (decor && !simple) {
        g.push(`[${decorIdx}:v]format=rgba,scale=${W}:${H},setpts=N/${FPS}/TB[dec]`)
        g.push(`[${cur}][dec]overlay=x=0:y=0:format=auto[e1]`)
        cur = 'e1'
      }
      titles.forEach((tx, i) => {
        g.push(`[${titleIdx + i}:v]format=rgba,setpts=N/${FPS}/TB[t${i}]`)
        g.push(`[${cur}][t${i}]overlay=x=${tx.x}:y=${tx.y}:format=auto[v${i + 1}]`)
        cur = `v${i + 1}`
      })
      g.push(`[${cur}]format=yuv420p[out]`)
      return runFfmpeg(
        [...inArgs, '-an', '-filter_complex', g.join(';'), '-map', '[out]', '-frames:v', String(p.frames), ...encodeSeg, segFiles[p.index]],
        { stallMs: 20000 },
      )
    }
    try {
      await attempt(false)
    } catch (err) {
      console.warn(`[render] segment ${p.index} failed, retrying without motion effects: ${(err as Error).message.split('\n')[0]}`)
      try {
        await attempt(true)
      } catch (err2) {
        throw new Error(`Segment ${p.index + 1} could not be rendered: ${(err2 as Error).message}`)
      }
    }
    doneFrames += p.frames
    report(0.22 + 0.48 * (doneFrames / totalFrames), 'Cutting to the beat')
  }
  const workers = Math.max(1, Math.min(3, cpus().length - 1))
  const queue = [...planned]
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let p = queue.shift(); p; p = queue.shift()) await runSegment(p)
    }),
  )
  await writeFile(path.join(jobDir, 'segments.txt'), segFiles.map((f) => `file '${path.basename(f)}'`).join('\n'))

  lap('segments rendered')
  // ---------- pass 3: join + finish + music ----------
  const args: string[] = ['-f', 'concat', '-safe', '0', '-i', path.join(jobDir, 'segments.txt')]
  const graph: string[] = []
  const input = 1

  const fin: string[] = [...gradeFilter(t.grade)]
  if (t.finish?.vignette) fin.push(`vignette=angle=${n(0.2 + 0.6 * Math.min(1, t.finish.vignette))}`)
  if (t.finish?.grain) fin.push(`noise=alls=${Math.round(t.finish.grain)}:allf=t+u`)
  if (t.finish?.letterbox) {
    const lb = n(Math.min(0.2, t.finish.letterbox))
    fin.push(`drawbox=x=0:y=0:w=iw:h=ih*${lb}:color=black:t=fill`, `drawbox=x=0:y=ih-ih*${lb}:w=iw:h=ih*${lb}:color=black:t=fill`)
  }
  const glow = Math.min(1, Math.max(0, t.finish?.glow ?? 0))
  if (glow > 0) {
    // soft-focus "dreamy" glow: screen-blend a blurred copy on top
    // (luma-only screen blend: same look, no costly RGB conversion)
    graph.push(`[0:v]setpts=N/${FPS}/TB,format=yuv420p,split[g0][g1]`)
    graph.push(`[g1]scale=${even(W / 4)}:${even(H / 4)},gblur=sigma=3,scale=${W}:${H}[g2]`)
    graph.push(`[g0][g2]blend=c0_mode=screen:c0_opacity=${n(0.6 * glow)}:c1_opacity=0:c2_opacity=0,${[...fin, 'format=yuv420p'].join(',')}[vout]`)
  } else {
    graph.push(`[0:v]setpts=N/${FPS}/TB,${[...fin, 'format=yuv420p'].join(',')}[vout]`)
  }

  // music
  args.push('-i', musicPath)
  const m = t.music
  const fo = Math.min(m.fadeOut ?? 0.6, total)
  const af = [
    `atrim=start=${n(m.start)}`,
    'asetpts=PTS-STARTPTS',
    `apad=whole_dur=${n(total)}`,
    `atrim=duration=${n(total)}`,
    `volume=${n(m.volume ?? 1)}`,
    ...(m.fadeIn ? [`afade=t=in:st=0:d=${n(m.fadeIn)}`] : []),
    ...(fo > 0 ? [`afade=t=out:st=${n(total - fo)}:d=${n(fo)}`] : []),
  ]
  graph.push(`[${input}:a]${af.join(',')}[aout]`)

  args.push(
    '-filter_complex', graph.join(';'),
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    '-t', n(total),
    job.outputPath,
  )
  await writeFile(path.join(jobDir, 'final-args.json'), JSON.stringify(args, null, 1)) // debug aid
  await runFfmpeg(args, { totalSeconds: total, stallMs: 45000, onProgress: (f) => report(0.72 + f * 0.27, 'Mixing in the music') })
  lap('final encode done')
  report(1, 'Done')
  return { duration: total }
}

export { templateDuration }
