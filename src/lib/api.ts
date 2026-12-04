import type { RenderStatus, TemplateSummary } from '../../shared/template.ts'

export async function fetchTemplates(): Promise<TemplateSummary[]> {
  const r = await fetch('/api/templates')
  if (!r.ok) throw new Error(`Could not load templates (${r.status})`)
  return r.json()
}

async function errorText(r: Response) {
  try {
    const j = await r.json()
    return j.error ?? r.statusText
  } catch {
    return r.statusText
  }
}

/** Uploads the recording, polls the render job and resolves with the finished MP4 blob. */
export async function renderReel(
  recording: Blob,
  templateId: string,
  seconds: number,
  onProgress: (p: number, stage: string) => void,
  signal: AbortSignal,
): Promise<{ blob: Blob; status: RenderStatus }> {
  const q = new URLSearchParams({ template: templateId, seconds: seconds.toFixed(2) })
  const r = await fetch(`/api/render?${q}`, {
    method: 'POST',
    body: recording,
    headers: { 'Content-Type': recording.type || 'video/webm' },
    signal,
  })
  if (!r.ok) throw new Error(await errorText(r))
  const { id } = (await r.json()) as { id: string }

  for (;;) {
    await new Promise((res) => setTimeout(res, 250))
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const s = await fetch(`/api/render/${id}`, { signal })
    if (!s.ok) throw new Error(await errorText(s))
    const status = (await s.json()) as RenderStatus
    onProgress(status.progress, status.stage ?? '')
    if (status.state === 'error') throw new Error(status.error ?? 'Render failed')
    if (status.state === 'done') {
      const v = await fetch(`/api/render/${id}/video`, { signal })
      if (!v.ok) throw new Error(await errorText(v))
      return { blob: await v.blob(), status }
    }
  }
}
