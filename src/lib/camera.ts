export async function openCamera(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser has no camera API. Use Chrome or Edge on http://localhost.')
  }
  // video only: the reel's sound is the template music, so no microphone prompt
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, facingMode: 'user' },
    })
  } catch (e) {
    // some webcams reject the HD request: fall back to whatever the camera offers
    if ((e as Error).name === 'OverconstrainedError' || (e as Error).name === 'NotReadableError') {
      return navigator.mediaDevices.getUserMedia({ audio: false, video: true })
    }
    throw e
  }
}

/** true when the stream still has a working video track */
export function hasLiveVideo(stream: MediaStream | null): boolean {
  return !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled)
}

export function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop())
}

const MIME_CANDIDATES = [
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/webm',
  'video/mp4;codecs=avc1',
  'video/mp4',
]

export interface Recording {
  stop: () => Promise<Blob>
  cancel: () => void
}

/**
 * Starts continuous recording of the camera stream. Chrome can refuse to start a given
 * codec (hardware encoder busy, unsupported resolution), so every supported format is
 * tried in turn, finishing with the browser default.
 */
export function startRecording(stream: MediaStream): Recording {
  const options: (MediaRecorderOptions | undefined)[] = [
    ...MIME_CANDIDATES.filter((m) => MediaRecorder.isTypeSupported(m)).map((mimeType) => ({
      mimeType,
      videoBitsPerSecond: 5_000_000,
    })),
    undefined,
  ]
  let lastError: unknown = new Error('No recording format available')
  for (const opt of options) {
    let rec: MediaRecorder
    try {
      rec = new MediaRecorder(stream, opt)
      rec.start(250)
    } catch (e) {
      lastError = e
      console.warn(`[recorder] ${opt?.mimeType ?? 'default'} failed to start:`, (e as Error).message)
      continue
    }
    return wrap(rec)
  }
  throw lastError
}

function wrap(rec: MediaRecorder): Recording {
  const chunks: Blob[] = []
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data)
  }
  return {
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        if (rec.state === 'inactive') return resolve(new Blob(chunks, { type: rec.mimeType }))
        rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType }))
        rec.onerror = () => reject(new Error('Recording failed'))
        rec.stop()
      }),
    cancel: () => {
      rec.ondataavailable = null
      if (rec.state !== 'inactive') rec.stop()
    },
  }
}
