// Recovery tests: simulates the camera/recorder failures seen on Windows and checks the booth heals itself.
// Start the app first (npm run dev), then: node scripts/e2e-recovery.mjs
import { chromium } from 'playwright-core'

const URL = process.env.APP_URL ?? 'http://localhost:5173/'
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: !process.env.HEADED,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})

// Test hooks injected before the app loads:
//   __failFirstMime: the first start() with an explicit mimeType throws (encoder refused a codec)
//   __badStream:     every start() on this stream throws (dead/blocked camera stream)
const hooks = () => {
  const orig = MediaRecorder.prototype.start
  window.__starts = []
  MediaRecorder.prototype.start = function (...a) {
    window.__starts.push(this.mimeType || 'default')
    if (window.__badStream && this.stream === window.__badStream) {
      throw new DOMException('There was an error starting the MediaRecorder.', 'NotSupportedError')
    }
    if (window.__failFirstMime) {
      window.__failFirstMime = false
      throw new DOMException('There was an error starting the MediaRecorder.', 'NotSupportedError')
    }
    return orig.apply(this, a)
  }
}

let failures = 0
async function scenario(name, setup) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(hooks)
  await page.goto(URL)
  await page.waitForSelector('.app.phase-idle', { timeout: 20000 })
  await page.waitForFunction(() => document.querySelector('video.cam')?.videoWidth > 0)
  await page.evaluate(setup)
  await page.click('.ready-btn')
  let outcome
  try {
    await page.waitForSelector('.app.phase-rendering, .app.phase-error', { timeout: 20000 })
    outcome = (await page.$('.app.phase-error')) ? `ERROR: ${await page.textContent('.error-msg')}` : 'recorded OK'
  } catch {
    outcome = 'TIMEOUT'
  }
  const starts = await page.evaluate(() => window.__starts)
  const ok = outcome === 'recorded OK' && errors.length === 0
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${outcome}; recorder attempts: ${starts.join(' -> ')}`)
  await page.close()
}

await scenario('A camera track ended before the take', () => {
  document.querySelector('video.cam').srcObject.getTracks().forEach((t) => t.stop())
})
await scenario('B recorder refuses the first codec', () => {
  window.__failFirstMime = true
})
await scenario('C recorder refuses every codec on this camera stream', () => {
  window.__badStream = document.querySelector('video.cam').srcObject
})

await browser.close()
console.log(failures ? `${failures} recovery scenario(s) FAILED` : 'ALL RECOVERY SCENARIOS PASS')
process.exit(failures ? 1 : 0)
