import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TemplateSummary } from '../shared/template.ts'
import './App.css'
import { fetchTemplates, renderReel } from './lib/api.ts'
import { hasLiveVideo, openCamera, startRecording, stopStream, type Recording } from './lib/camera.ts'

/*
 * One screen, one state machine:
 *   idle -> preroll -> recording -> rendering -> rating -> countdown
 *        -> mistake (90s wedding reel) -> sorry -> [fixing] -> playing (Pull Up) -> next -> recording ...
 * Both reels render in parallel from the same take; the "mistake" one is waited for first.
 * Each phase owns an effect; leaving the phase (or pressing STOP) cleans it up.
 */
type ErrorKind = 'camera' | 'record' | 'render' | 'other'
type Phase =
  | 'boot'
  | 'idle'
  | 'preroll'
  | 'recording'
  | 'rendering'
  | 'rating'
  | 'countdown'
  | 'mistake'
  | 'sorry'
  | 'fixing'
  | 'playing'
  | 'next'
  | 'error'

/** the real reel, and the cheesy one that plays first "by mistake" (remove its JSON to skip the joke) */
const MAIN_TEMPLATE = 'pull-up'
const MISTAKE_TEMPLATE = '90s-wedding'

const PREROLL_SECONDS = 3
const RATING_SECONDS = 4.5
const COUNTDOWN_SECONDS = 3
const SORRY_SECONDS = 4
const NEXT_TAKE_SECONDS = 5

const RATING_LINES: Record<number, string> = {
  2: 'Two stars. The camera tried its best.',
  3: 'Three stars. Solid. Respectable. Mid.',
  4: 'Four stars. Main character loading…',
  5: 'FIVE STARS. Certified heartbreaker.',
}

const QUIPS = [
  'Calibrating jawline…',
  'Syncing to the beat…',
  'Adding main-character energy…',
  'Colour grading your aura…',
  'Polishing the cheekbones…',
  'Applying cinematic lighting…',
  'Loading confidence…',
]

function useTicker(active: boolean, seconds: number, onDone: () => void) {
  const [left, setLeft] = useState(seconds)
  const done = useRef(onDone)
  useEffect(() => {
    done.current = onDone
  })
  useEffect(() => {
    if (!active) return
    const start = performance.now()
    setLeft(seconds)
    const id = setInterval(() => {
      const remaining = seconds - (performance.now() - start) / 1000
      if (remaining <= 0) {
        clearInterval(id)
        done.current()
      } else setLeft(remaining)
    }, 50)
    return () => clearInterval(id)
  }, [active, seconds])
  return left
}

export default function App() {
  const [phase, setPhase] = useState<Phase>('boot')
  const [templates, setTemplates] = useState<TemplateSummary[]>([])
  const [error, setError] = useState<string>('')
  const [cameraOk, setCameraOk] = useState(false)
  const [recElapsed, setRecElapsed] = useState(0)
  const [progress, setProgress] = useState(0)
  const [stage, setStage] = useState('')
  const [quip, setQuip] = useState(0)
  const [reelUrl, setReelUrl] = useState('')
  const [mistakeUrl, setMistakeUrl] = useState('')
  const [mainError, setMainError] = useState('')
  const [mainProgress, setMainProgress] = useState(0)
  const [rating, setRating] = useState(4)
  const [needsTap, setNeedsTap] = useState(false)
  const [lastRenderMs, setLastRenderMs] = useState<number | null>(null)
  const [takes, setTakes] = useState(0)

  const camRef = useRef<HTMLVideoElement>(null)
  const reelRef = useRef<HTMLVideoElement>(null)
  const mistakeRef = useRef<HTMLVideoElement>(null)
  const jobsRef = useRef<{ ctrl: AbortController; first: Promise<void> } | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const recordingRef = useRef<{ blob: Blob; seconds: number } | null>(null)

  const template = useMemo(
    () => templates.find((t) => t.id === MAIN_TEMPLATE) ?? templates.find((t) => t.id !== MISTAKE_TEMPLATE) ?? templates[0],
    [templates],
  )
  const mistakeTpl = useMemo(
    () => (template?.id === MISTAKE_TEMPLATE ? undefined : templates.find((t) => t.id === MISTAKE_TEMPLATE)),
    [templates, template],
  )

  // ---- boot: camera + templates ----
  const errorKindRef = useRef<ErrorKind>('other')
  const [errorKind, setErrorKind] = useState<ErrorKind>('other')
  const fail = useCallback((kind: ErrorKind, message: string) => {
    errorKindRef.current = kind
    setErrorKind(kind)
    setError(message)
    setPhase('error')
  }, [])

  /** opens (or re-opens) the webcam; with quiet=true a failure is returned instead of shown */
  const startCamera = useCallback(
    async (isCancelled: () => boolean = () => false, quiet = false): Promise<boolean> => {
      try {
        const stream = await openCamera()
        if (isCancelled()) {
          stopStream(stream)
          return false
        }
        stopStream(streamRef.current)
        streamRef.current = stream
        if (camRef.current) camRef.current.srcObject = stream
        // if Windows hands the camera to another app, the track ends: note it so the next take reconnects
        stream.getVideoTracks().forEach((t) => {
          t.onended = () => {
            if (streamRef.current === stream) setCameraOk(false)
          }
        })
        setCameraOk(true)
        return true
      } catch (e) {
        const err = e as Error
        setCameraOk(false)
        if (quiet) return false
        fail(
          'camera',
          err.name === 'NotAllowedError'
            ? 'Camera permission was blocked. Allow the camera in the address bar, then press Retry.'
            : err.name === 'NotFoundError'
              ? 'No camera found. Plug in a webcam and press Retry.'
              : err.name === 'NotReadableError'
                ? 'The camera is busy in another app or tab (Teams, Zoom, Windows Camera, another browser tab or an editor preview). Close it, then press Retry.'
                : `Camera error: ${err.message}`,
        )
        return false
      }
    },
    [fail],
  )

  // camera dropped while waiting on the ready screen: reconnect quietly in the background
  useEffect(() => {
    if (cameraOk || phase !== 'idle') return
    let cancelled = false
    const id = setInterval(async () => {
      if (!cancelled && (await startCamera(() => cancelled, true))) clearInterval(id)
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [cameraOk, phase, startCamera])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const list = await fetchTemplates()
        if (cancelled) return
        if (!list.length) throw new Error('No templates found in /templates')
        setTemplates(list)
      } catch (e) {
        fail('other', (e as Error).message)
        return
      }
      if (await startCamera(() => cancelled)) setPhase('idle')
    })()
    return () => {
      cancelled = true
    }
  }, [startCamera, fail])

  // keep the camera attached to the <video> after re-renders
  useEffect(() => {
    if (camRef.current && streamRef.current && camRef.current.srcObject !== streamRef.current) {
      camRef.current.srcObject = streamRef.current
    }
  })

  /** uploads the take and renders both reels in parallel; `first` resolves when the first reel to show is ready */
  const startRenders = useCallback(
    (blob: Blob, seconds: number) => {
      jobsRef.current?.ctrl.abort()
      const ctrl = new AbortController()
      setProgress(0)
      setMainProgress(0)
      setStage('Uploading footage')
      setMainError('')
      setReelUrl((old) => (old && URL.revokeObjectURL(old), ''))
      setMistakeUrl((old) => (old && URL.revokeObjectURL(old), ''))
      const renderMain = () =>
        renderReel(blob, template!.id, seconds, (p, st) => {
          setMainProgress(p)
          if (!mistakeTpl) {
            setProgress(p)
            if (st) setStage(st)
          }
        }, ctrl.signal).then(({ blob: mp4, status }) => {
          if (ctrl.signal.aborted) return
          setLastRenderMs(status.elapsedMs ?? null)
          setReelUrl(URL.createObjectURL(mp4))
        })
      let first: Promise<void>
      let main: Promise<void>
      if (mistakeTpl) {
        // the joke reel renders first (that's what plays first); the real one renders while it plays
        first = renderReel(blob, mistakeTpl.id, seconds, (p, st) => {
          setProgress(p)
          if (st) setStage(st)
        }, ctrl.signal)
          .then(({ blob: mp4 }) => {
            if (!ctrl.signal.aborted) setMistakeUrl(URL.createObjectURL(mp4))
          })
          .catch((e: Error) => {
            if (e.name === 'AbortError' || ctrl.signal.aborted) throw e
            console.warn('[booth] mistake reel failed, skipping the joke:', e.message)
          })
        main = first.then(renderMain)
      } else {
        main = renderMain()
        first = main
      }
      main.catch((e: Error) => {
        if (e.name !== 'AbortError' && !ctrl.signal.aborted) setMainError(e.message)
      })
      first.catch(() => {})
      jobsRef.current = { ctrl, first }
    },
    [template, mistakeTpl],
  )

  // ---- preroll: "get in frame 3-2-1" before the very first take ----
  const prerollLeft = useTicker(phase === 'preroll', PREROLL_SECONDS, () => setPhase('recording'))

  // ---- recording ----
  useEffect(() => {
    if (phase !== 'recording' || !template) return
    let cancelled = false
    let rec: Recording | null = null
    let tick: ReturnType<typeof setInterval> | undefined
    let stop: ReturnType<typeof setTimeout> | undefined
    setRecElapsed(0)
    ;(async () => {
      // the webcam can drop between takes (another app grabbed it, USB hiccup): reconnect first
      if (!hasLiveVideo(streamRef.current)) {
        console.warn('[booth] camera feed is not live, reconnecting')
        if (!(await startCamera(() => cancelled)) || cancelled) return
      }
      try {
        rec = startRecording(streamRef.current!)
      } catch (first) {
        // a fresh camera stream usually fixes "There was an error starting the MediaRecorder"
        console.warn('[booth] recorder failed to start, reopening camera:', (first as Error).message)
        if (!(await startCamera(() => cancelled)) || cancelled) return
        try {
          rec = startRecording(streamRef.current!)
        } catch (e) {
          fail(
            'record',
            `Chrome could not start recording (${(e as Error).message}). Close other apps or tabs using the camera, then press Retry. If it keeps happening, restart Chrome.`,
          )
          return
        }
      }
      if (cancelled) {
        rec.cancel()
        return
      }
      const seconds = template.record.seconds
      const start = performance.now()
      tick = setInterval(() => setRecElapsed((performance.now() - start) / 1000), 50)
      stop = setTimeout(async () => {
        clearInterval(tick)
        try {
          const blob = await rec!.stop()
          if (cancelled) return
          if (blob.size < 1000) throw new Error('The recording came out empty. Check the camera, then press Retry.')
          recordingRef.current = { blob, seconds: (performance.now() - start) / 1000 }
          startRenders(blob, recordingRef.current.seconds)
          setPhase('rendering')
        } catch (e) {
          if (!cancelled) fail('record', (e as Error).message)
        }
      }, seconds * 1000)
    })()
    return () => {
      cancelled = true
      clearInterval(tick)
      clearTimeout(stop)
      rec?.cancel()
    }
  }, [phase, template, startCamera, fail, startRenders])

  // ---- rendering: wait for the first reel, then the rating ----
  useEffect(() => {
    if (phase !== 'rendering' || !jobsRef.current) return
    let cancelled = false
    const quipTimer = setInterval(() => setQuip((q) => (q + 1) % QUIPS.length), 1600)
    jobsRef.current.first
      .then(() => {
        if (cancelled) return
        setTakes((n) => n + 1)
        setRating(2 + Math.floor(Math.random() * 4)) // 2..5 stars
        setPhase('rating')
      })
      .catch((e: Error) => {
        if (!cancelled && e.name !== 'AbortError') fail('render', e.message)
      })
    return () => {
      cancelled = true
      clearInterval(quipTimer)
    }
  }, [phase, fail])

  // ---- rating -> countdown -> mistake reel -> sorry -> real reel ----
  useTicker(phase === 'rating', RATING_SECONDS, () => setPhase('countdown'))
  const countdownLeft = useTicker(phase === 'countdown', COUNTDOWN_SECONDS, () =>
    setPhase(mistakeTpl && mistakeUrl ? 'mistake' : reelUrl ? 'playing' : 'fixing'),
  )
  useTicker(phase === 'sorry', SORRY_SECONDS, () => setPhase(reelUrl ? 'playing' : 'fixing'))

  // the real reel is still rendering after the apology: show progress until it lands
  useEffect(() => {
    if (phase !== 'fixing') return
    const quipTimer = setInterval(() => setQuip((q) => (q + 1) % QUIPS.length), 1600)
    if (reelUrl) setPhase('playing')
    else if (mainError) fail('render', mainError)
    return () => clearInterval(quipTimer)
  }, [phase, reelUrl, mainError, fail])

  useEffect(() => {
    if (phase !== 'playing' && phase !== 'mistake') return
    const v = phase === 'mistake' ? mistakeRef.current : reelRef.current
    if (!v) return
    v.currentTime = 0
    v.muted = false
    setNeedsTap(false)
    v.play().catch(() => setNeedsTap(true)) // autoplay with sound blocked: ask for one tap
  }, [phase, reelUrl, mistakeUrl])

  // ---- next take ----
  const nextLeft = useTicker(phase === 'next', NEXT_TAKE_SECONDS, () => setPhase('recording'))

  // ---- controls ----
  const ready = useCallback(() => {
    if (phase === 'idle' && cameraOk && template) setPhase('preroll')
  }, [phase, cameraOk, template])

  const stop = useCallback(() => {
    reelRef.current?.pause()
    mistakeRef.current?.pause()
    jobsRef.current?.ctrl.abort()
    setPhase(cameraOk ? 'idle' : 'error')
  }, [cameraOk])

  const retry = useCallback(async () => {
    setError('')
    // re-render the same take only when the render itself failed; otherwise make sure the camera works
    if (errorKindRef.current === 'render' && recordingRef.current && hasLiveVideo(streamRef.current)) {
      startRenders(recordingRef.current.blob, recordingRef.current.seconds)
      setPhase('rendering')
      return
    }
    if (!hasLiveVideo(streamRef.current) || errorKindRef.current === 'record' || errorKindRef.current === 'camera') {
      if (!(await startCamera())) return
    }
    setPhase('idle')
  }, [startCamera, startRenders])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else document.documentElement.requestFullscreen().catch(() => {})
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return
      if ((e.key === ' ' || e.key === 'Enter') && phase === 'idle') {
        e.preventDefault()
        ready()
      } else if (e.key === 'Escape' && phase !== 'idle' && phase !== 'boot') stop()
      else if (e.key.toLowerCase() === 'f') toggleFullscreen()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, ready, stop, toggleFullscreen])

  // ---- view ----
  const shown = phase === 'mistake' && mistakeTpl ? mistakeTpl : template
  const aspect = shown ? `${shown.output.width} / ${shown.output.height}` : '9 / 16'
  const mirror = template?.mirror !== false
  const recSeconds = template?.record.seconds ?? 1
  const cue = template?.record.cues?.filter((c) => c.at <= recElapsed + 0.05).at(-1)
  const beat = template ? 60 / template.bpm : 0.5
  const showReel = phase === 'playing' || phase === 'mistake'
  const looping = phase !== 'idle' && phase !== 'boot' && phase !== 'error'

  return (
    <div className={`app phase-${phase}`}>
      <div className="bg-blob b1" />
      <div className="bg-blob b2" />
      <div className="bg-blob b3" />

      <header className="topbar">
        <div className="logo">
          CONFIDENCE <span>BOOSTER</span>
        </div>
        <div className="topbar-right">
          {takes > 0 && <span className="pill">Takes: {takes}</span>}
          {lastRenderMs != null && <span className="pill">Last render {(lastRenderMs / 1000).toFixed(1)}s</span>}
          <button className="icon-btn" onClick={toggleFullscreen} title="Fullscreen (F)">
            ⛶
          </button>
        </div>
      </header>

      <main className="stage-wrap">
        <div
          className={`stage ${phase === 'recording' ? 'is-recording' : ''}`}
          style={{ aspectRatio: aspect, ['--beat' as string]: `${beat}s` }}
        >
          <video
            ref={camRef}
            className={`cam ${mirror ? 'mirror' : ''} ${showReel ? 'hidden' : ''}`}
            autoPlay
            playsInline
            muted
          />
          {reelUrl && (
            <video
              ref={reelRef}
              data-reel="main"
              className={`reel ${phase === 'playing' ? '' : 'hidden'}`}
              src={reelUrl}
              playsInline
              preload="auto"
              onEnded={() => setPhase(looping ? 'next' : 'idle')}
            />
          )}
          {mistakeUrl && (
            <video
              ref={mistakeRef}
              data-reel="mistake"
              className={`reel ${phase === 'mistake' ? '' : 'hidden'}`}
              src={mistakeUrl}
              playsInline
              preload="auto"
              onEnded={() => setPhase(looping ? 'sorry' : 'idle')}
            />
          )}

          {phase === 'boot' && (
            <div className="overlay center">
              <div className="spinner" />
              <p className="hint">Waking up the camera…</p>
            </div>
          )}

          {phase === 'idle' && (
            <div className="overlay idle">
              <div className="idle-title">
                <span>Step in.</span>
                <span>Press ready.</span>
                <span className="grad">Become cinema.</span>
              </div>
              <button className="ready-btn" onClick={ready} disabled={!cameraOk || !template}>
                <span>READY</span>
              </button>
              <p className="hint">Space / Enter to start · F fullscreen</p>
            </div>
          )}

          {phase === 'preroll' && (
            <div className="overlay center dim">
              <p className="kicker">Get in frame</p>
              <div key={Math.ceil(prerollLeft)} className="big-number pop">
                {Math.ceil(prerollLeft)}
              </div>
            </div>
          )}

          {phase === 'recording' && (
            <div className="overlay rec">
              <div className="rec-top">
                <span className="rec-dot" /> REC
                <span className="rec-time">{Math.max(0, recSeconds - recElapsed).toFixed(1)}s</span>
              </div>
              {cue && (
                <div key={cue.text} className="cue">
                  {cue.text}
                </div>
              )}
              <div className="rec-bar">
                <div style={{ width: `${Math.min(100, (recElapsed / recSeconds) * 100)}%` }} />
              </div>
            </div>
          )}

          {(phase === 'rendering' || phase === 'fixing') && (
            <div className="overlay center render">
              <div className="orb">
                <div className="ring r1" />
                <div className="ring r2" />
                <div className="ring r3" />
                <div className="pct">{Math.round((phase === 'fixing' ? mainProgress : progress) * 100)}%</div>
              </div>
              <p key={quip} className="quip">
                {phase === 'fixing' ? 'Fixing my mistake…' : QUIPS[quip]}
              </p>
              <div className="progress">
                <div style={{ width: `${Math.round((phase === 'fixing' ? mainProgress : progress) * 100)}%` }} />
              </div>
              <p className="hint">{phase === 'fixing' ? 'Rendering the RIGHT reel' : stage}</p>
            </div>
          )}

          {phase === 'rating' && (
            <div className="overlay center rating">
              <p className="kicker">Confidence rating</p>
              <div className="stars">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span
                    key={i}
                    className={`star ${i < rating ? 'on' : ''}`}
                    style={{ animationDelay: `${0.3 + i * 0.35}s` }}
                  >
                    ★
                  </span>
                ))}
              </div>
              <div className="rating-score" style={{ animationDelay: `${0.3 + 5 * 0.35}s` }}>
                {rating}/5
              </div>
              <p className="rating-line" style={{ animationDelay: `${0.5 + 5 * 0.35}s` }}>
                {RATING_LINES[rating]}
              </p>
            </div>
          )}

          {phase === 'sorry' && (
            <div className="overlay center sorry">
              <div className="sorry-emoji">🙏</div>
              <p className="sorry-title">SORRY SORRY!</p>
              <p className="sorry-sub">Wrong reel. I'm not a human, I make mistakes too 😅</p>
              <p className="hint">{reelUrl ? 'Playing your REAL reel…' : 'Fixing it right now…'}</p>
            </div>
          )}

          {phase === 'countdown' && (
            <div className="overlay center countdown">
              <p className="kicker">Your reel drops in</p>
              <div key={Math.ceil(countdownLeft)} className="big-number blast">
                {Math.ceil(countdownLeft)}
              </div>
              <div key={`b${Math.ceil(countdownLeft)}`} className="burst" />
            </div>
          )}

          {(phase === 'playing' || phase === 'mistake') && needsTap && (
            <button
              className="overlay center tap"
              onClick={() => {
                ;(phase === 'mistake' ? mistakeRef : reelRef).current?.play()
                setNeedsTap(false)
              }}
            >
              <span>▶ TAP TO PLAY</span>
            </button>
          )}

          {phase === 'next' && (
            <div className="overlay center dim">
              <p className="kicker">Next take in</p>
              <div key={Math.ceil(nextLeft)} className="big-number pop">
                {Math.ceil(nextLeft)}
              </div>
              <p className="hint">Strike a new pose</p>
            </div>
          )}

          {phase === 'error' && (
            <div className="overlay center error">
              <p className="kicker">Something went wrong</p>
              <p className="error-msg">{error}</p>
              <div className="row">
                <button className="btn" onClick={retry}>
                  Retry
                </button>
                {cameraOk && errorKind === 'render' && (
                  <button className="btn ghost" onClick={() => setPhase('idle')}>
                    Back to camera
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="controls">
          {looping && (
            <div className="row">
              {phase === 'playing' && reelUrl && (
                <a className="btn ghost" href={reelUrl} download={`confidence-reel-${takes}.mp4`}>
                  ⬇ Save reel
                </a>
              )}
              {phase === 'mistake' && mistakeUrl && (
                <a className="btn ghost" href={mistakeUrl} download={`90s-wedding-${takes}.mp4`}>
                  ⬇ Save this masterpiece
                </a>
              )}
              <button className="btn stop" onClick={stop}>
                ■ Stop (Esc)
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
