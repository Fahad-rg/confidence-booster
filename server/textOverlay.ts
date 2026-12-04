import { GlobalFonts, createCanvas, type SKRSContext2D } from '@napi-rs/canvas'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TextOverlay } from '../shared/template.ts'

// Titles are drawn here, frame by frame, as small transparent PNG sequences and
// composited with ffmpeg's overlay filter. This avoids ffmpeg's drawtext (missing
// from some builds) and lets any animation (pop, slide, echo) work on every OS.

const FONTS: [file: string, family: string][] = [
  ['Anton-Regular.ttf', 'Anton'],
  ['Poppins-ExtraBold.ttf', 'Poppins'],
  ['SpaceGrotesk.ttf', 'Space Grotesk'],
]

let fontsLoaded = false
function loadFonts(root: string) {
  if (fontsLoaded) return
  for (const [file, family] of FONTS) GlobalFonts.registerFromPath(path.join(root, 'public/fonts', file), family)
  fontsLoaded = true
}

const easeOut = (p: number) => 1 - (1 - p) * (1 - p)
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

export interface TextSequence {
  /** printf-style pattern for ffmpeg's image2 input, e.g. .../text0_%04d.png */
  pattern: string
  x: number
  y: number
  frames: number
}

export async function renderTextSequence(
  root: string,
  text: TextOverlay,
  width: number,
  height: number,
  fps: number,
  /** frames in the whole sequence (the segment length); frames outside the title are transparent */
  totalFrames: number,
  startFrame: number,
  lengthFrames: number,
  outPrefix: string,
): Promise<TextSequence> {
  const duration = lengthFrames / fps
  loadFonts(root)
  const size = Math.round((text.size ?? 0.13) * width)
  const font = `${size}px "${text.font ?? 'Anton'}"`
  const measure = createCanvas(16, 16).getContext('2d')
  measure.font = font

  // word-wrap to 88% of width
  const maxW = width * 0.88
  const lines: string[] = []
  for (const para of text.content.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/)) {
      const test = line ? `${line} ${word}` : word
      if (measure.measureText(test).width > maxW && line) {
        lines.push(line)
        line = word
      } else line = test
    }
    lines.push(line)
  }

  const lineH = size * 1.08
  const blockH = lineH * lines.length
  const pos = text.position ?? 'center'
  const centerY = (text.y ?? (pos === 'top' ? 0.16 : pos === 'bottom' ? 0.8 : 0.5)) * height
  const textW = Math.max(...lines.map((l) => measure.measureText(l).width))
  const echo = text.echo
  const echoMax = echo ? (echo.scale ?? 1.6) * (1 + (echo.grow ?? 0.25)) : 1
  const anim = text.animate ?? 'slide'
  const slide = anim === 'slide' ? height * 0.035 : 0

  // one fixed crop box for every frame, big enough for the largest echo and the slide
  const pad = Math.ceil(size * 0.6)
  const halfW = (textW * echoMax) / 2 + pad
  const halfH = (blockH * echoMax) / 2 + pad
  const boxX = Math.max(0, Math.floor(width / 2 - halfW))
  const boxY = Math.max(0, Math.floor(centerY - halfH))
  const boxW = Math.min(width, Math.ceil(width / 2 + halfW)) - boxX
  const boxH = Math.min(height, Math.ceil(centerY + halfH + slide)) - boxY
  const W2 = boxW & ~1
  const H2 = boxH & ~1

  const drawLines = (ctx: SKRSContext2D, scale: number, alpha: number, style: 'main' | 'echo', yOff: number) => {
    if (alpha <= 0.002) return
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.translate(width / 2 - boxX, centerY - boxY + yOff)
    ctx.scale(scale, scale)
    ctx.font = font
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    lines.forEach((line, i) => {
      const y = -blockH / 2 + lineH / 2 + i * lineH
      if (style === 'echo') {
        ctx.fillStyle = text.color ?? '#ffffff'
        ctx.fillText(line, 0, y)
        return
      }
      if (text.glow) {
        ctx.save()
        ctx.shadowColor = text.glow
        ctx.shadowBlur = size * 0.45
        ctx.fillStyle = text.glow
        ctx.fillText(line, 0, y)
        ctx.restore()
      }
      if (text.stroke !== 'none') {
        ctx.lineJoin = 'round'
        ctx.lineWidth = Math.max(2, size * 0.09)
        ctx.strokeStyle = text.stroke ?? 'rgba(0,0,0,0.85)'
        ctx.strokeText(line, 0, y)
      }
      ctx.fillStyle = text.color ?? '#ffffff'
      ctx.fillText(line, 0, y)
    })
    ctx.restore()
  }

  const fadeT = Math.min(0.1, duration / 3)
  await mkdir(path.dirname(outPrefix), { recursive: true })
  const canvas = createCanvas(W2, H2)
  const ctx = canvas.getContext('2d')
  const file = (f: number) => `${outPrefix}_${String(f).padStart(4, '0')}.png`
  const blank = canvas.toBuffer('image/png')
  for (let f = 0; f < totalFrames; f++) {
    const local = f - startFrame
    if (local < 0 || local >= lengthFrames) {
      await writeFile(file(f), blank)
      continue
    }
    const t = local / fps
    const alpha = anim === 'none' ? 1 : clamp01(Math.min((t + 1 / fps) / fadeT, (duration - t) / fadeT))
    const pop = anim === 'pop' ? 0.86 + 0.14 * easeOut(clamp01(t / 0.12)) : 1
    const yOff = slide * Math.pow(1 - clamp01(t / 0.25), 2)
    ctx.clearRect(0, 0, W2, H2)
    if (echo) {
      const grow = 1 + (echo.grow ?? 0.25) * clamp01(t / duration)
      drawLines(ctx, (echo.scale ?? 1.6) * grow, (echo.opacity ?? 0.35) * alpha, 'echo', yOff)
    }
    drawLines(ctx, pop, alpha, 'main', yOff)
    await writeFile(file(f), canvas.toBuffer('image/png'))
  }
  return { pattern: `${outPrefix}_%04d.png`, x: boxX, y: boxY, frames: totalFrames }
}
