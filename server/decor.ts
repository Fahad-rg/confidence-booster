import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { DecorItem } from '../shared/template.ts'

// Procedural 90s-wedding decorations (flower rings, borders, petals, sparkles, hearts).
// Drawn at half resolution as transparent PNG sequences (one frame per segment frame)
// and scaled up by ffmpeg, which keeps rendering fast and looks suitably dreamy.

type Rnd = () => number
function rng(seed: number): Rnd {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}
const TAU = Math.PI * 2
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
const easeOut = (p: number) => 1 - Math.pow(1 - clamp01(p), 3)

type Flower = 'rose' | 'pinkRose' | 'marigold' | 'violet' | 'pansy'

function leaf(ctx: SKRSContext2D, x: number, y: number, r: number, a: number) {
  const g = ctx.createLinearGradient(x - r, y, x + r, y)
  g.addColorStop(0, '#0f5e1c')
  g.addColorStop(1, '#4caf50')
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(a)
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.ellipse(r * 0.6, 0, r * 0.75, r * 0.3, 0, 0, TAU)
  ctx.fill()
  ctx.restore()
}

function rose(ctx: SKRSContext2D, x: number, y: number, r: number, rnd: Rnd, pink = false) {
  const c = pink ? ['#ff9ccc', '#ff3d8b', '#a3004e'] : ['#ff5a6e', '#d6002a', '#6d0013']
  for (let layer = 0; layer < 3; layer++) {
    const n = 6 - layer
    const lr = r * (1 - layer * 0.27)
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU + layer * 0.7 + rnd() * 0.4
      const px = x + Math.cos(a) * lr * 0.42
      const py = y + Math.sin(a) * lr * 0.42
      const g = ctx.createRadialGradient(px, py, lr * 0.05, px, py, lr * 0.7)
      g.addColorStop(0, c[0])
      g.addColorStop(0.55, c[1])
      g.addColorStop(1, c[2])
      ctx.fillStyle = g
      ctx.beginPath()
      ctx.ellipse(px, py, lr * 0.6, lr * 0.46, a, 0, TAU)
      ctx.fill()
    }
  }
  ctx.strokeStyle = pink ? 'rgba(120,0,60,0.55)' : 'rgba(70,0,10,0.6)'
  ctx.lineWidth = Math.max(1, r * 0.07)
  ctx.beginPath()
  ctx.arc(x, y, r * 0.2, 0.3, TAU * 0.8)
  ctx.stroke()
  ctx.fillStyle = 'rgba(255,255,255,0.18)'
  ctx.beginPath()
  ctx.ellipse(x - r * 0.25, y - r * 0.3, r * 0.3, r * 0.14, -0.6, 0, TAU)
  ctx.fill()
}

function marigold(ctx: SKRSContext2D, x: number, y: number, r: number, rnd: Rnd) {
  for (let ring = 3; ring >= 0; ring--) {
    const n = 8 + ring * 5
    const rr = r * (0.25 + ring * 0.22)
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU + rnd() * 0.5
      const px = x + Math.cos(a) * rr * 0.85
      const py = y + Math.sin(a) * rr * 0.85
      ctx.fillStyle = ['#ff8f00', '#ffa000', '#ffc107', '#ffb300'][(i + ring) % 4]
      ctx.beginPath()
      ctx.arc(px, py, r * (0.2 + rnd() * 0.08), 0, TAU)
      ctx.fill()
    }
  }
  ctx.fillStyle = '#e65100'
  ctx.beginPath()
  ctx.arc(x, y, r * 0.18, 0, TAU)
  ctx.fill()
}

function fivePetal(ctx: SKRSContext2D, x: number, y: number, r: number, rnd: Rnd, kind: 'violet' | 'pansy') {
  const rot = rnd() * TAU
  for (let i = 0; i < 5; i++) {
    const a = rot + (i / 5) * TAU
    const px = x + Math.cos(a) * r * 0.45
    const py = y + Math.sin(a) * r * 0.45
    let col: string[]
    if (kind === 'violet') col = ['#f3c4ff', '#b14bd6', '#5e1580']
    else col = i < 2 ? ['#8fa8ff', '#3a4fd6', '#1a237e'] : ['#fff59d', '#fdd835', '#c79100']
    const g = ctx.createRadialGradient(px, py, 0, px, py, r * 0.6)
    g.addColorStop(0, col[0])
    g.addColorStop(0.6, col[1])
    g.addColorStop(1, col[2])
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.ellipse(px, py, r * 0.52, r * 0.4, a, 0, TAU)
    ctx.fill()
  }
  ctx.fillStyle = kind === 'violet' ? '#ffe082' : '#3e2723'
  ctx.beginPath()
  ctx.arc(x, y, r * 0.16, 0, TAU)
  ctx.fill()
}

function drawFlower(ctx: SKRSContext2D, f: Flower, x: number, y: number, r: number, rnd: Rnd) {
  if (f === 'rose') rose(ctx, x, y, r, rnd)
  else if (f === 'pinkRose') rose(ctx, x, y, r, rnd, true)
  else if (f === 'marigold') marigold(ctx, x, y, r, rnd)
  else fivePetal(ctx, x, y, r, rnd, f)
}

/** A wreath of flowers with leaves, pre-drawn once. */
function ringSprite(flower: Flower, R: number, seed: number): Canvas {
  const fr = flower === 'violet' || flower === 'pansy' ? R * 0.15 : R * 0.2
  const size = Math.ceil((R + fr * 1.6) * 2)
  const c = createCanvas(size, size)
  const ctx = c.getContext('2d')
  const rnd = rng(seed)
  const cx = size / 2
  const n = Math.round((TAU * R) / (fr * 1.25))
  for (let i = 0; i < n * 1.3; i++) {
    const a = rnd() * TAU
    leaf(ctx, cx + Math.cos(a) * R, cx + Math.sin(a) * R, fr * 1.1, a + (rnd() - 0.5) * 2)
  }
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + rnd() * 0.15
    const rr = R + (rnd() - 0.5) * fr * 0.5
    drawFlower(ctx, flower, cx + Math.cos(a) * rr, cx + Math.sin(a) * rr, fr * (0.85 + rnd() * 0.35), rnd)
  }
  return c
}

/** A bank of flowers along the bottom edge, pre-drawn once. */
function borderSprite(flower: Flower, w: number, h: number, seed: number): Canvas {
  const c = createCanvas(w, Math.ceil(h * 0.32))
  const ctx = c.getContext('2d')
  const rnd = rng(seed)
  const fr = w * (flower === 'violet' ? 0.07 : 0.1)
  const top = c.height * 0.25
  for (let i = 0; i < 40; i++) leaf(ctx, rnd() * w, top + rnd() * c.height, fr * 1.2, rnd() * TAU)
  for (let row = 0; row < 3; row++) {
    const n = Math.ceil(w / (fr * 1.5)) + 1
    for (let i = 0; i < n; i++) {
      const x = (i + (row % 2) * 0.5) * fr * 1.5 + (rnd() - 0.5) * fr * 0.4
      const y = top + row * fr * 1.1 + rnd() * fr * 0.4
      drawFlower(ctx, flower, x, y, fr * (0.8 + rnd() * 0.4), rnd)
    }
  }
  return c
}

function heart(ctx: SKRSContext2D, x: number, y: number, s: number) {
  ctx.beginPath()
  ctx.moveTo(x, y + s * 0.3)
  ctx.bezierCurveTo(x, y, x - s * 0.5, y, x - s * 0.5, y + s * 0.3)
  ctx.bezierCurveTo(x - s * 0.5, y + s * 0.6, x, y + s * 0.8, x, y + s)
  ctx.bezierCurveTo(x, y + s * 0.8, x + s * 0.5, y + s * 0.6, x + s * 0.5, y + s * 0.3)
  ctx.bezierCurveTo(x + s * 0.5, y, x, y, x, y + s * 0.3)
  ctx.closePath()
}

function sparkle(ctx: SKRSContext2D, x: number, y: number, s: number, alpha: number) {
  ctx.save()
  ctx.globalAlpha = alpha
  const g = ctx.createRadialGradient(x, y, 0, x, y, s)
  g.addColorStop(0, 'rgba(255,255,255,1)')
  g.addColorStop(0.3, 'rgba(255,250,220,0.6)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(x, y, s, 0, TAU)
  ctx.fill()
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  ctx.moveTo(x, y - s * 1.6)
  ctx.lineTo(x + s * 0.12, y)
  ctx.lineTo(x, y + s * 1.6)
  ctx.lineTo(x - s * 0.12, y)
  ctx.closePath()
  ctx.moveTo(x - s * 1.6, y)
  ctx.lineTo(x, y + s * 0.12)
  ctx.lineTo(x + s * 1.6, y)
  ctx.lineTo(x, y - s * 0.12)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

const RINGS: Partial<Record<DecorItem, Flower>> = {
  roseRing: 'rose',
  pinkRoseRing: 'pinkRose',
  marigoldRing: 'marigold',
  violetRing: 'violet',
  pansyRing: 'pansy',
}
const BORDERS: Partial<Record<DecorItem, Flower>> = {
  roseBorder: 'rose',
  violetBorder: 'violet',
  marigoldBorder: 'marigold',
}

/**
 * Writes `frames` half-resolution transparent PNGs (<prefix>_0000.png …) with the decor animated.
 * `ringCenter` is where wreaths sit, as fractions of the frame (around the person's head).
 */
export async function renderDecorSequence(
  items: DecorItem[],
  width: number,
  height: number,
  fps: number,
  frames: number,
  outPrefix: string,
  seed: number,
  ringCenter = { x: 0.5, y: 0.4, r: 0.42 },
): Promise<string> {
  const W = Math.round(width / 2)
  const H = Math.round(height / 2)
  const canvas = createCanvas(W, H)
  const ctx = canvas.getContext('2d')
  const rnd = rng(seed)

  const rings = items.filter((i) => RINGS[i]).map((i, k) => ringSprite(RINGS[i]!, W * ringCenter.r, seed + k * 31))
  const borders = items.filter((i) => BORDERS[i]).map((i, k) => borderSprite(BORDERS[i]!, W, H, seed + 7 + k * 17))
  const petals = items.includes('petals')
    ? Array.from({ length: 22 }, () => ({
        x: rnd() * W,
        y: rnd() * H,
        v: H * (0.12 + rnd() * 0.18),
        sway: W * (0.02 + rnd() * 0.04),
        ph: rnd() * TAU,
        s: W * (0.014 + rnd() * 0.014),
        rot: rnd() * TAU,
        col: ['#ff6f91', '#ff3d5a', '#ffb3c6', '#e5004f'][Math.floor(rnd() * 4)],
      }))
    : []
  const sparkles = items.includes('sparkles')
    ? Array.from({ length: 12 }, () => ({ x: rnd() * W, y: rnd() * H * 0.85, ph: rnd() * TAU, s: W * (0.012 + rnd() * 0.02), sp: 3 + rnd() * 4 }))
    : []
  const hearts = items.includes('hearts')
    ? Array.from({ length: 8 }, () => ({ x: rnd() * W, y: H * (0.2 + rnd() * 0.8), v: H * (0.05 + rnd() * 0.08), s: W * (0.04 + rnd() * 0.04), ph: rnd() * TAU }))
    : []

  await mkdir(path.dirname(outPrefix), { recursive: true })
  const file = (f: number) => `${outPrefix}_${String(f).padStart(4, '0')}.png`
  for (let f = 0; f < frames; f++) {
    // decor animates at half the frame rate: odd frames reuse the previous image (cheaper, still smooth)
    if (f % 2 === 1) {
      await copyFile(file(f - 1), file(f))
      continue
    }
    const t = f / fps
    ctx.clearRect(0, 0, W, H)
    const intro = easeOut(t / 0.45)

    for (const b of borders) {
      ctx.drawImage(b, 0, H - b.height + (1 - intro) * b.height * 0.8)
    }
    rings.forEach((r, k) => {
      ctx.save()
      ctx.globalAlpha = clamp01(t / 0.2)
      ctx.translate(W * ringCenter.x, H * ringCenter.y)
      ctx.rotate(t * 0.18 * (k % 2 ? -1 : 1))
      ctx.scale(0.55 + 0.45 * intro, 0.55 + 0.45 * intro)
      ctx.drawImage(r, -r.width / 2, -r.height / 2)
      ctx.restore()
    })
    for (const h of hearts) {
      const y = (((h.y - h.v * t) % H) + H) % H
      ctx.save()
      ctx.globalAlpha = 0.75
      ctx.strokeStyle = '#7fd8ff'
      ctx.lineWidth = Math.max(1.5, h.s * 0.12)
      ctx.shadowColor = '#3fb6ff'
      ctx.shadowBlur = h.s * 0.6
      heart(ctx, h.x + Math.sin(t * 2 + h.ph) * W * 0.02, y, h.s)
      ctx.stroke()
      ctx.restore()
    }
    for (const p of petals) {
      const y = (p.y + p.v * t) % (H + p.s * 4) - p.s * 2
      const x = p.x + Math.sin(t * 1.6 + p.ph) * p.sway
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(p.rot + t * 2)
      ctx.fillStyle = p.col
      ctx.globalAlpha = 0.9
      ctx.beginPath()
      ctx.ellipse(0, 0, p.s, p.s * 0.6, 0, 0, TAU)
      ctx.fill()
      ctx.restore()
    }
    for (const s of sparkles) {
      const a = Math.max(0, Math.sin(t * s.sp + s.ph))
      if (a > 0.05) sparkle(ctx, s.x, s.y, s.s, a)
    }
    await writeFile(file(f), canvas.toBuffer('image/png'))
  }
  return `${outPrefix}_%04d.png`
}

/** Soft oval mask (white = person) with a long fade at the bottom, like a 90s portrait vignette. */
export async function renderPersonMask(w: number, h: number, outPath: string): Promise<void> {
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext('2d')
  const img = ctx.createImageData(w, h)
  for (let y = 0; y < h; y++) {
    const ny = (y / h - 0.44) / 0.52
    const bottom = 1 - clamp01((y / h - 0.6) / 0.38)
    for (let x = 0; x < w; x++) {
      const nx = (x / w - 0.5) / 0.5
      const d = Math.sqrt(nx * nx + ny * ny)
      const edge = clamp01((1 - d) / 0.3)
      const v = Math.round(255 * edge * edge * (3 - 2 * edge) * bottom)
      const i = (y * w + x) * 4
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v
      img.data[i + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  await writeFile(outPath, canvas.toBuffer('image/png'))
}
