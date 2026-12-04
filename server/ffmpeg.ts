import { spawn } from 'node:child_process'
import ffmpegStatic from 'ffmpeg-static'

/** FFMPEG_PATH env var wins, then the bundled ffmpeg-static binary, then whatever is on PATH. */
export const FFMPEG: string = process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string | null) || 'ffmpeg'

export interface RunOptions {
  cwd?: string
  /** total output seconds, used to turn ffmpeg's out_time into 0..1 progress */
  totalSeconds?: number
  onProgress?: (fraction: number) => void
  /** kill ffmpeg if it reports no progress for this long (default 30 s) */
  stallMs?: number
}

export interface RunResult {
  /** last out_time ffmpeg reported, seconds */
  outSeconds: number
  stderr: string
}

/** Runs ffmpeg with -progress on stdout so we can report real progress. Rejects with stderr on failure. */
export function runFfmpeg(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const full = ['-hide_banner', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1', '-y', ...args]
    const child = spawn(FFMPEG, full, { cwd: opts.cwd, windowsHide: true })
    let stderr = ''
    let outSeconds = 0
    let buf = ''
    let stalled = false
    const stallMs = opts.stallMs ?? 30000
    let watchdog = setTimeout(onStall, stallMs)
    function onStall() {
      stalled = true
      child.kill('SIGKILL')
    }
    child.stdout.on('data', (d: Buffer) => {
      clearTimeout(watchdog)
      watchdog = setTimeout(onStall, stallMs)
      buf += d.toString()
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line)
        if (m) {
          outSeconds = Number(m[1]) / 1e6
          if (opts.totalSeconds && opts.onProgress) {
            opts.onProgress(Math.max(0, Math.min(1, outSeconds / opts.totalSeconds)))
          }
        }
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
      if (stderr.length > 20000) stderr = stderr.slice(-20000)
    })
    child.on('error', (err) => {
      clearTimeout(watchdog)
      reject(new Error(`Could not start ffmpeg (${FFMPEG}): ${err.message}`))
    })
    child.on('close', (code, signal) => {
      clearTimeout(watchdog)
      if (stalled) reject(new Error(`ffmpeg stalled (no progress for ${stallMs / 1000}s) and was stopped\n${stderr.trim().slice(-2000)}`))
      else if (code === 0) resolve({ outSeconds, stderr })
      else reject(new Error(`ffmpeg exited with code ${code}${signal ? ` (signal ${signal})` : ''}\n${stderr.trim().slice(-3000)}`))
    })
  })
}

export async function ffmpegVersion(): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(FFMPEG, ['-version'], { windowsHide: true })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.on('error', () => resolve('not found'))
    child.on('close', () => resolve(out.split('\n')[0] || 'unknown'))
  })
}
