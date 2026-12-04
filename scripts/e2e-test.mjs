// End-to-end booth test with a simulated webcam.
// Start the app first (npm run dev), then: npm run test:e2e
// Uses your installed Google Chrome (or CHROME_PATH). Screenshots go to test-results/.
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'

const URL = process.env.APP_URL ?? 'http://localhost:5173/'
const out = 'test-results'
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: process.env.HEADED ? false : true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
const errors = []
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
page.on('pageerror', (e) => errors.push(e.message))

const t0 = Date.now()
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s] ${msg}`)
const phase = (p, timeout = 60000) => page.waitForSelector(`.app.phase-${p}`, { timeout })
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` })

await page.goto(URL)
await phase('idle', 20000)
await page.waitForFunction(() => document.querySelector('video.cam')?.videoWidth > 0)
log('camera live')
await shot('1-ready')

await page.click('.ready-btn')
await phase('preroll')
await page.waitForTimeout(400)
await shot('2-preroll')
await phase('recording', 10000)
log('recording')
await page.waitForTimeout(2000)
await shot('3-recording')
await phase('rendering', 15000)
log('rendering')
await page.waitForTimeout(1500)
await shot('4-rendering')
await phase('rating', 240000)
log('rating')
await page.waitForTimeout(2600)
const stars = await page.$$eval('.star.on', (els) => els.length)
log(`rating shows ${stars} stars`)
await shot('5-rating')
await phase('countdown', 15000)
log('countdown')
await page.waitForTimeout(300)
await shot('6-countdown')
let mistake = null
await page.waitForSelector('.app.phase-mistake, .app.phase-playing, .app.phase-fixing', { timeout: 15000 })
if (await page.$('.app.phase-mistake')) {
  await page.waitForTimeout(2500)
  mistake = await (await page.$('video[data-reel="mistake"]')).evaluate((v) => ({ playing: !v.paused, t: v.currentTime, duration: v.duration, muted: v.muted, w: v.videoWidth, h: v.videoHeight }))
  log(`mistake reel ${JSON.stringify(mistake)}`)
  await shot('7-mistake-reel')
  await phase('sorry', 30000)
  log('sorry sorry')
  await page.waitForTimeout(800)
  await shot('8-sorry')
}
await phase('playing', 120000)
await page.waitForTimeout(2500)
const reelEl = await page.$('video[data-reel="main"]')
const reel = await reelEl.evaluate((v) => ({ playing: !v.paused, t: v.currentTime, duration: v.duration, muted: v.muted, w: v.videoWidth, h: v.videoHeight }))
log(`real reel ${JSON.stringify(reel)}`)
const tap = await page.$('.overlay.tap')
await shot('9-real-reel')
await phase('next', 30000)
log('next-take countdown')
await shot('10-next-take')
await phase('recording', 15000)
log('loop restarted recording automatically')
await page.keyboard.press('Escape')
await phase('idle', 5000)
log('stopped with Esc')

await browser.close()
const ok = reel.playing && reel.t > 1 && !reel.muted && reel.w === 720 && !tap && errors.length === 0 &&
  stars >= 2 && stars <= 5 && (!mistake || (mistake.playing && mistake.h === 1280 && !mistake.muted))
console.log(errors.length ? `console errors:\n${errors.join('\n')}` : 'no console errors')
console.log(ok ? 'E2E PASS' : 'E2E FAIL')
process.exit(ok ? 0 : 1)
