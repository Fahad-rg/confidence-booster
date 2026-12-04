import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Connect, Plugin } from 'vite'
import type { RenderStatus, Template, TemplateSummary } from '../shared/template.ts'
import { templateDuration } from '../shared/template.ts'
import { FFMPEG, ffmpegVersion } from './ffmpeg.ts'
import { renderReel } from './render.ts'

/**
 * Local render API, mounted inside the Vite dev/preview server so the whole app
 * runs from a single `npm run dev`:
 *   GET  /api/health
 *   GET  /api/templates
 *   POST /api/render?template=<id>&seconds=<recorded>   body = raw video blob
 *   GET  /api/render/<job>                               status + progress
 *   GET  /api/render/<job>/video                         finished MP4
 */

const MAX_UPLOAD = 200 * 1024 * 1024

async function loadTemplates(root: string): Promise<Template[]> {
  const dir = path.join(root, 'templates')
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  const out: Template[] = []
  for (const f of files) {
    try {
      const t = JSON.parse(await readFile(path.join(dir, f), 'utf8')) as Template
      t.id ||= path.basename(f, '.json')
      out.push(t)
    } catch (e) {
      console.error(`[templates] ${f} is not valid JSON: ${(e as Error).message}`)
    }
  }
  return out
}

function summary(t: Template): TemplateSummary {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    output: t.output,
    record: t.record,
    bpm: t.music.bpm,
    mirror: t.mirror !== false,
    duration: templateDuration(t),
    segmentCount: t.segments.length,
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_UPLOAD) {
        reject(new Error('Upload too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('close', () => {
      if (!req.complete) reject(new Error('Upload aborted'))
    })
    req.on('error', reject)
  })
}

export function boothApi(): Plugin {
  let root = process.cwd()
  const jobs = new Map<string, RenderStatus & { file?: string; dir: string }>()

  const middleware = (): Connect.NextHandleFunction => async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/api/')) return next()
    try {
      if (url.pathname === '/api/health') {
        return json(res, 200, { ok: true, ffmpeg: FFMPEG, version: await ffmpegVersion() })
      }

      if (url.pathname === '/api/templates' && req.method === 'GET') {
        const list = (await loadTemplates(root)).map(summary)
        return json(res, 200, list)
      }

      if (url.pathname === '/api/render' && req.method === 'POST') {
        const id = url.searchParams.get('template') ?? ''
        const template = (await loadTemplates(root)).find((t) => t.id === id)
        if (!template) return json(res, 404, { error: `Template "${id}" not found` })
        const body = await readBody(req)
        if (body.length < 1000) return json(res, 400, { error: 'Recording is empty' })

        const jobId = randomUUID().slice(0, 8)
        const dir = path.join(root, '.cache/jobs', jobId)
        mkdirSync(dir, { recursive: true })
        const type = String(req.headers['content-type'] ?? '')
        const inputPath = path.join(dir, type.includes('mp4') ? 'input.mp4' : 'input.webm')
        await writeFile(inputPath, body)

        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
        const outputFile = `reel-${stamp}-${template.id}.mp4`
        const outputPath = path.join(root, 'output', outputFile)
        mkdirSync(path.dirname(outputPath), { recursive: true })

        const job: RenderStatus & { file?: string; dir: string } = { id: jobId, state: 'rendering', progress: 0, stage: 'Starting', dir }
        jobs.set(jobId, job)
        const started = Date.now()
        const seconds = Number(url.searchParams.get('seconds')) || undefined
        console.log(`[render ${jobId}] ${template.id}, ${(body.length / 1e6).toFixed(1)} MB upload`)

        renderReel({
          root,
          jobDir: dir,
          inputPath,
          outputPath,
          template,
          recordedSeconds: seconds,
          onProgress: (p, stage) => {
            job.progress = p
            job.stage = stage
          },
        })
          .then(() => {
            job.state = 'done'
            job.progress = 1
            job.file = outputPath
            job.outputFile = outputFile
            job.elapsedMs = Date.now() - started
            console.log(`[render ${jobId}] done in ${(job.elapsedMs / 1000).toFixed(1)}s -> output/${outputFile}`)
          })
          .catch((err: Error) => {
            job.state = 'error'
            job.error = err.message
            console.error(`[render ${jobId}] failed: ${err.message}`)
          })

        return json(res, 202, { id: jobId })
      }

      const m = /^\/api\/render\/([\w-]+)(\/video)?$/.exec(url.pathname)
      if (m && req.method === 'GET') {
        const job = jobs.get(m[1])
        if (!job) return json(res, 404, { error: 'Unknown job' })
        if (!m[2]) {
          const { file: _f, dir: _d, ...status } = job
          return json(res, 200, status)
        }
        if (job.state !== 'done' || !job.file) return json(res, 409, { error: 'Not ready' })
        res.statusCode = 200
        res.setHeader('Content-Type', 'video/mp4')
        res.setHeader('Content-Length', statSync(job.file).size)
        res.setHeader('Cache-Control', 'no-store')
        createReadStream(job.file).pipe(res)
        return
      }

      return json(res, 404, { error: 'Not found' })
    } catch (err) {
      console.error('[api]', err)
      return json(res, 500, { error: (err as Error).message })
    }
  }

  const cleanOldJobs = () => {
    const base = path.join(root, '.cache/jobs')
    if (!existsSync(base)) return
    const cutoff = Date.now() - 30 * 60 * 1000
    for (const d of readdirSync(base)) {
      const p = path.join(base, d)
      try {
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }

  return {
    name: 'confidence-booster-api',
    configureServer(server) {
      root = server.config.root
      cleanOldJobs()
      setInterval(cleanOldJobs, 10 * 60 * 1000).unref()
      server.middlewares.use(middleware())
    },
    configurePreviewServer(server) {
      root = server.config.root
      server.middlewares.use(middleware())
    },
  }
}
