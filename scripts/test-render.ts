// Offline render test: makes a fake 6 s "camera" clip and renders a template without the browser.
// Usage: node scripts/test-render.ts [templateId] [optional input video instead of the synthetic clip]
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { runFfmpeg } from '../server/ffmpeg.ts'
import { renderReel } from '../server/render.ts'
import type { Template } from '../shared/template.ts'

const root = path.resolve(import.meta.dirname, '..')
const id = process.argv[2] ?? 'pull-up'
const template = JSON.parse(readFileSync(path.join(root, 'templates', `${id}.json`), 'utf8')) as Template
const dir = path.join(root, '.cache/jobs/test')
mkdirSync(dir, { recursive: true })
mkdirSync(path.join(root, 'output'), { recursive: true })
const input = process.argv[3] ? path.resolve(process.argv[3]) : path.join(dir, 'fake-camera.webm')
if (!process.argv[3]) await runFfmpeg(['-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=30:duration=${template.record.seconds}`, '-c:v', 'libvpx', '-b:v', '2M', input])
const out = path.join(root, 'output', `test-${id}.mp4`)
const t0 = Date.now()
let last = ''
const r = await renderReel({
  root, jobDir: dir, inputPath: input, outputPath: out, template,
  onProgress: (p, s) => { const l = `${s} ${Math.round(p * 100)}%`; if (l !== last && p * 100 % 10 < 3) console.log(l); last = l },
})
console.log(`rendered ${r.duration.toFixed(2)}s reel in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${out}`)
