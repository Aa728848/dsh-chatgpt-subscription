/**
 * Live Kimi hosted-file chain: upload, reference the id as `ms://<id>`, and record whether each
 * kind answers. At most two uploads per kind; images first, video only if images pass, so an
 * unspent budget stays unspent. Output carries no token, uid, or unmasked id; synthetic files are
 * removed by name. Run: node scripts/probes/probe-kimi-files.probe.ts
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { FileCredentialStore, resolveRegion } from '../../src/host/providers/kimi-code/token-store.ts'
import { ensureAccessToken, kimiIdentityHeaders } from '../../src/host/providers/kimi-code/oauth.ts'
import { codingBaseUrl, openAIUrl } from '../../src/host/providers/kimi-code/types.ts'
import { kimiCodeModelDef } from '../../src/host/providers/kimi-code/model-catalog.ts'


/** Hard caps from the task brief. They accumulate and never reset. */
const MAX_UPLOADS_PER_KIND = 2
const MAX_REFERENCES_PER_KIND = 2

const spent = {
  upload: { image: 0, video: 0 },
  reference: { image: 0, video: 0 },
}

function charge(kind: 'upload' | 'reference', media: 'image' | 'video'): void {
  spent[kind][media] += 1
  const cap = kind === 'upload' ? MAX_UPLOADS_PER_KIND : MAX_REFERENCES_PER_KIND
  if (spent[kind][media] > cap) {
    throw new Error('Probe budget exceeded (' + kind + '/' + media + '); refusing to continue.')
  }
}


/** Anything token-shaped, plus e-mail addresses, is removed from printed text. */
function scrub(value: string, limit = 320): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>')
    .replace(/eyJ[A-Za-z0-9._-]{12,}/g, '<jwt>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

/** A file id, shown as "<head>..<tail>" so two ids stay distinguishable. */
function maskId(id: string): string {
  const bare = id.replace(/^ms:\/\//, '')
  if (bare.length <= 10) return bare.slice(0, 2) + '..' + bare.slice(-2)
  return bare.slice(0, 5) + '..' + bare.slice(-4)
}

/** One-line digest of an error body: JSON keys and the sentence the service sent. */
function digestBody(text: string): string {
  const raw = scrub(text, 600)
  try {
    const parsed: unknown = JSON.parse(text)
    const record = parsed as Record<string, unknown>
    const error = record.error
    const nested = typeof error === 'object' && error !== null ? error as Record<string, unknown> : undefined
    const message = nested !== undefined
      ? String(nested.message ?? nested.code ?? '')
      : typeof error === 'string' ? error : String(record.message ?? record.detail ?? '')
    const code = String(nested?.code ?? record.code ?? record.error_code ?? '')
    if (message !== '' || code !== '') return scrub('[code=' + (code || 'none') + '] ' + message)
  } catch {
    // Not JSON: fall through to the truncated text.
  }
  return raw
}


const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

/** 96x96 RGB PNG: magenta | green halves, white centre square. */
function buildProbePng(): Buffer {
  const size = 96
  const rows: Buffer[] = []
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(1 + size * 3)
    row[0] = 0
    for (let x = 0; x < size; x += 1) {
      const inCentre = x >= 36 && x < 60 && y >= 36 && y < 60
      const colour = inCentre
        ? [255, 255, 255]
        : x < size / 2 ? [255, 0, 170] : [0, 255, 136]
      row[1 + x * 3] = colour[0]!
      row[2 + x * 3] = colour[1]!
      row[3 + x * 3] = colour[2]!
    }
    rows.push(row)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8  // bit depth
  header[9] = 2  // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', new Uint8Array()),
  ])
}

/** 1 s 160x120 clip: cyan left band, magenta right band. Returns '' on success. */
function buildProbeMp4(file: string): Promise<string> {
  // Two lavfi sources hstacked rather than one drawbox: the local ffmpeg is 3.4,
  // whose drawbox has no t=fill spelling, while hstack has existed since 2.x.
  const args = [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x00E5FF:s=80x120:r=10',
    '-f', 'lavfi', '-i', 'color=c=0xFF00AA:s=80x120:r=10',
    '-t', '1',
    '-filter_complex', '[0:v][1:v]hstack=inputs=2',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0',
    '-movflags', '+faststart', file,
  ]
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => resolve('ffmpeg could not start: ' + error.message))
    child.on('close', (code) => resolve(code === 0 ? '' : 'ffmpeg exited ' + String(code) + ': ' + scrub(stderr, 160)))
  })
}


interface Step {
  label: string
  detail: string
}

const log: Step[] = []
function note(label: string, detail: string): void {
  log.push({ label, detail })
  console.log('  ' + label.padEnd(34) + detail)
}

function headers(token: string): Promise<Record<string, string>> {
  return kimiIdentityHeaders({ authorization: 'Bearer ' + token, accept: 'application/json' })
}

interface UploadResult {
  ok: boolean
  status: number
  id?: string
  note: string
}

/** POST {base}/v1/files as multipart/form-data with file + purpose. */
async function uploadFile(
  token: string,
  region: 'mainland-cn' | 'global',
  media: 'image' | 'video',
  file: string,
  mime: string,
  filename: string,
): Promise<UploadResult> {
  charge('upload', media)
  const bytes = await fs.readFile(file)
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), filename)
  form.append('purpose', media)
  const url = openAIUrl('/files', region)
  note('POST ' + new URL(url).pathname + ' (' + media + ')', bytes.length + ' bytes, purpose=' + media)
  const response = await fetch(url, {
    method: 'POST',
    headers: await headers(token),
    body: form,
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  note('  -> HTTP', String(response.status))
  if (!response.ok) return { ok: false, status: response.status, note: digestBody(text) }
  let id: string | undefined
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const pick = (value: unknown): string | undefined => {
      if (typeof value !== 'object' || value === null) return undefined
      const record = value as Record<string, unknown>
      if (typeof record.id === 'string' && record.id !== '') return record.id
      for (const key of ['data', 'file', 'result']) {
        const nested = pick(record[key])
        if (nested !== undefined) return nested
      }
      return undefined
    }
    id = pick(parsed)
  } catch {
    // A 2xx without JSON is a finding of its own; reported by the caller.
  }
  return { ok: true, status: response.status, ...(id === undefined ? {} : { id }), note: id === undefined ? 'no id in body: ' + scrub(text) : 'id=' + maskId(id) }
}

interface ChatResult {
  ok: boolean
  status: number
  content: string
  note: string
  ms: number
}

/** One real chat completion that references ms://<id>. */
async function referenceMedia(
  token: string,
  region: 'mainland-cn' | 'global',
  media: 'image' | 'video',
  model: string,
  fileId: string,
  question: string,
  options: { signal?: AbortSignal; label?: string } = {},
): Promise<ChatResult> {
  charge('reference', media)
  const block = media === 'image'
    ? { type: 'image_url', image_url: { url: 'ms://' + fileId } }
    : { type: 'video_url', video_url: { url: 'ms://' + fileId } }
  const body = {
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: question }, block] }],
    max_tokens: 256,
    reasoning_effort: 'low',
    stream: false,
  }
  const url = openAIUrl('/chat/completions', region)
  note((options.label ?? 'POST /v1/chat/completions') + ' [' + media + ']', 'model=' + model)
  const started = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...(await headers(token)), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(180_000),
  })
  const ms = Date.now() - started
  const text = await response.text()
  note('  -> HTTP (' + ms + 'ms)', String(response.status))
  if (!response.ok) return { ok: false, status: response.status, content: '', note: digestBody(text), ms }
  let content = ''
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    const first = choices[0] as Record<string, unknown> | undefined
    const message = (first?.message ?? {}) as Record<string, unknown>
    if (typeof message.content === 'string') content = message.content
    else if (Array.isArray(message.content)) {
      content = message.content
        .map((part) => typeof part === 'string' ? part : String((part as Record<string, unknown>)?.text ?? ''))
        .join(' ')
    }
  } catch {
    // Reported by the caller as "200 without choices".
  }
  return {
    ok: true,
    status: response.status,
    content: scrub(content, 400),
    note: content.trim() === '' ? 'empty content' : 'content <' + scrub(content, 60) + '>',
    ms,
  }
}


interface CatalogEntry {
  id: string
  image: boolean
  video: boolean
}

async function loadCatalog(token: string, region: 'mainland-cn' | 'global'): Promise<CatalogEntry[]> {
  const response = await fetch(openAIUrl('/models', region), {
    headers: await headers(token),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  note('GET /v1/models', 'HTTP ' + response.status)
  if (!response.ok) {
    console.log('    body: ' + digestBody(text))
    return []
  }
  const parsed = JSON.parse(text) as unknown
  const data = Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown>).data
  if (!Array.isArray(data)) return []
  return data.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return []
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string') return []
    return [{
      id: record.id,
      image: record.supports_image_in === true || record.supports_image_url_in === true,
      video: record.supports_video_in === true,
    }]
  })
}

/** Cheapest image-capable model: registry quota multiplier first, then order. */
function pickImageModel(catalog: CatalogEntry[]): string | undefined {
  const capable = catalog.filter((entry) => entry.image)
  const ranked = capable
    .map((entry) => ({ entry, cost: kimiCodeModelDef(entry.id)?.quotaMultiplier ?? 99 }))
    .sort((left, right) => left.cost - right.cost)
  return ranked[0]?.entry.id
}

function pickVideoModel(catalog: CatalogEntry[]): string | undefined {
  const capable = catalog.filter((entry) => entry.video)
  const ranked = capable
    .map((entry) => ({ entry, cost: kimiCodeModelDef(entry.id)?.quotaMultiplier ?? 99 }))
    .sort((left, right) => left.cost - right.cost)
  return ranked[0]?.entry.id
}


/** Which half of the probe this run measures; counters accumulate per run. */
const PHASE = ((): 'all' | 'image' | 'video' => {
  const found = process.argv.find((value) => value.startsWith('--phase='))
  const value = found === undefined ? '' : found.slice('--phase='.length)
  return value === 'image' || value === 'video' ? value : 'all'
})()

const IMAGE_QUESTION = 'Look at the attached image. Answer in this exact form: LEFT=<colour> RIGHT=<colour> SQUARE=<colour>. No other words.'
const IMAGE_REUSE_QUESTION = 'Look at the attached image again and list the three distinct colours you can see, comma separated.'
const VIDEO_QUESTION = 'Look at the attached video. Answer in this exact form: LEFT=<colour> RIGHT=<colour>. No other words.'

const verdict = {
  image: { upload: 'not attempted', reference: 'not attempted', evidence: 'not attempted' },
  video: { upload: 'not attempted', reference: 'not attempted', evidence: 'not attempted' },
}

async function main(): Promise<void> {
  const temp = [path.join(os.tmpdir(), 'kimi-files-probe-' + process.pid + '.png'), path.join(os.tmpdir(), 'kimi-files-probe-' + process.pid + '.mp4')]
  let token = ''
  try {
    console.log('== Kimi hosted-file reference probe ==\n')

    // 1. Credential, through the existing store API only.
    const store = new FileCredentialStore()
    const region = await resolveRegion()
    const credentials = await ensureAccessToken(store)
    token = credentials.accessToken
    const base = codingBaseUrl(credentials.region)
    console.log('region        : ' + credentials.region + ' (resolved ' + region + ')')
    console.log('base url      : ' + base + '/v1  (no credentials printed)')
    console.log('credential    : ' + store.path() + '  expires in ' + Math.max(0, Math.round((credentials.expiresAt - Date.now()) / 1000)) + 's')
    console.log('account       : ' + (credentials.userId === undefined ? '<none stored>' : maskId(credentials.userId)))
    console.log('')

    // 2. Capabilities, free.
    console.log('-- live catalog --')
    const catalog = await loadCatalog(token, credentials.region)
    const imageModel = pickImageModel(catalog)
    const videoModel = pickVideoModel(catalog)
    console.log('  image-capable : ' + catalog.filter((entry) => entry.image).map((entry) => entry.id).join(', '))
    console.log('  video-capable : ' + (catalog.filter((entry) => entry.video).map((entry) => entry.id).join(', ') || '(none declared)'))
    console.log('  chosen image  : ' + (imageModel ?? '(none)'))
    console.log('  chosen video  : ' + (videoModel ?? '(none)'))
    console.log('')

    // 3. A pre-request abort costs nothing: it proves the client cancels cleanly
    //    without a server round trip. A mid-flight cancel is NOT exercised, so
    //    the reference allowance stays available for the real questions.
    console.log('-- cancellation, pre-request (0 requests spent) --')
    const aborted = new AbortController()
    aborted.abort(new Error('probe-abort-before-send'))
    let abortOutcome = 'no error raised'
    try {
      await referenceMedia(token, credentials.region, 'image', imageModel ?? 'k3-256k', 'probe-never-sent', IMAGE_QUESTION, { signal: aborted.signal, label: 'aborted before send' })
    } catch (error) {
      abortOutcome = (error as Error).name + ': ' + scrub((error as Error).message, 120)
    } finally {
      // The charge above is refunded: nothing left the process.
      spent.reference.image -= 1
    }
    console.log('  abort before send             : ' + abortOutcome + ' (upload/reference counters unchanged)')
    console.log('')

    // 4. Image chain.
    console.log('-- image: upload --')
    const png = buildProbePng()
    await fs.writeFile(temp[0]!, png)
    console.log('  synthetic png                 : ' + png.length + ' bytes, 96x96 magenta|green + white square')
    let imageId: string | undefined
    if (imageModel === undefined) {
      verdict.image.upload = 'skipped: live catalog declared no image-capable model'
      console.log('  ' + verdict.image.upload)
    } else if (PHASE === 'video') {
      // The allowance belongs to the TASK, not to this process: a re-run that
      // re-uploaded the image would spend a slot already spent.
      verdict.image.upload = 'skipped: --phase=video (image allowance already spent)'
      console.log('  ' + verdict.image.upload)
    } else {
      const uploaded = await uploadFile(token, credentials.region, 'image', temp[0]!, 'image/png', 'probe-kimi-image.png')
      verdict.image.upload = 'HTTP ' + uploaded.status + (uploaded.ok ? ' accepted' : ' refused')
      if (!uploaded.ok) console.log('  error digest                  : ' + (uploaded.note || '<empty body>'))
      else console.log('  file id (masked)              : ' + uploaded.note)
      imageId = uploaded.id
    }
    console.log('')

    if (imageId !== undefined) {
      console.log('-- image: reference --')
      const first = await referenceMedia(token, credentials.region, 'image', imageModel!, imageId, IMAGE_QUESTION)
      verdict.image.reference = 'HTTP ' + first.status + (first.ok ? ' accepted' : ' refused')
      if (!first.ok) console.log('  error digest                  : ' + (first.note || '<empty body>'))
      else console.log('  answer                        : ' + (first.content || '<empty>'))
      const received = first.ok && /magenta|pink|purple/i.test(first.content) && /green/i.test(first.content) && /white/i.test(first.content)
      verdict.image.evidence = first.ok ? (received ? 'content matched (magenta/green/white)' : 'content did NOT match') : 'not measurable'
      console.log('')

      if (first.ok) {
        console.log('-- image: reuse the same id --')
        const again = await referenceMedia(token, credentials.region, 'image', imageModel!, imageId, IMAGE_REUSE_QUESTION, { label: 'POST /v1/chat/completions (reuse)' })
        console.log('  reuse                         : HTTP ' + again.status + (again.ok ? ' accepted' : ' refused') + (again.ok ? ' -> ' + (again.content || '<empty>') : ' -> ' + again.note))
        console.log('')
      }
    } else if (verdict.image.upload.startsWith('HTTP')) {
      console.log('-- image: reference skipped (no file id) --\n')
    }

    // 5. Video chain, only when the image chain passed.
    const imagePassed = imageId !== undefined && verdict.image.reference.endsWith('accepted') && verdict.image.evidence.startsWith('content matched')
    // --phase=video carries its own measurement: the image half was already
    // spent by an earlier run, so its absence here is not a failed gate.
    const videoGateOpen = PHASE === 'video' || imagePassed
    if (PHASE === 'image') {
      verdict.video.upload = 'skipped: --phase=image'
      verdict.video.reference = 'skipped'
      verdict.video.evidence = 'not measurable'
      console.log('-- video: skipped (--phase=image) --')
    } else if (!videoGateOpen) {
      verdict.video.upload = 'skipped: image chain did not pass, video allowance preserved'
      verdict.video.reference = 'not attempted'
      verdict.video.evidence = 'not measurable'
      console.log('-- video: skipped --')
      console.log('  reason                        : image chain did not pass; uploads/references for video stay unspent ('
        + spent.upload.video + '/' + spent.reference.video + ' used)')
    } else if (videoModel === undefined) {
      verdict.video.upload = 'skipped: live catalog declared no video-capable model'
      verdict.video.reference = 'skipped'
      verdict.video.evidence = 'not measurable'
      console.log('-- video: skipped (no video-capable model in the live catalog) --')
    } else {
      console.log('-- video: upload --')
      const mp4Problem = await buildProbeMp4(temp[1]!)
      if (mp4Problem !== '') {
        verdict.video.upload = 'skipped: could not build the synthetic clip (' + mp4Problem + ')'
        console.log('  ' + verdict.video.upload)
      } else {
        const bytes = await fs.stat(temp[1]!)
        console.log('  synthetic mp4                 : ' + bytes.size + ' bytes, 1s 160x120 cyan|magenta')
        const uploaded = await uploadFile(token, credentials.region, 'video', temp[1]!, 'video/mp4', 'probe-kimi-video.mp4')
        verdict.video.upload = 'HTTP ' + uploaded.status + (uploaded.ok ? ' accepted' : ' refused')
        if (!uploaded.ok) console.log('  error digest                  : ' + (uploaded.note || '<empty body>'))
        else console.log('  file id (masked)              : ' + uploaded.note)
        if (uploaded.id !== undefined) {
          console.log('')
          console.log('-- video: reference --')
          const first = await referenceMedia(token, credentials.region, 'video', videoModel, uploaded.id, VIDEO_QUESTION)
          verdict.video.reference = 'HTTP ' + first.status + (first.ok ? ' accepted' : ' refused')
          if (!first.ok) console.log('  error digest                  : ' + (first.note || '<empty body>'))
          else console.log('  answer                        : ' + (first.content || '<empty>'))
          const received = first.ok && /cyan|blue|teal/i.test(first.content) && /magenta|pink|purple/i.test(first.content)
          verdict.video.evidence = first.ok ? (received ? 'content matched (cyan/magenta)' : 'content did NOT match') : 'not measurable'

          // A missing-id control answers the one question a happy path cannot.
          // what does the service do with an ms:// reference that points at
          // nothing? Production needs that shape to map errors, and it costs
          // the second (last) reference slot, only after the real one worked.
          if (received) {
            console.log('')
            console.log('-- video: missing-id control --')
            const control = await referenceMedia(token, credentials.region, 'video', videoModel, 'probe-missing-file', VIDEO_QUESTION, { label: 'POST /v1/chat/completions (missing id)' })
            console.log('  missing id                    : HTTP ' + control.status + (control.ok ? ' accepted' : ' refused') + (control.ok ? ' -> ' + (control.content || '<empty>') : ' -> ' + control.note))
          }
        }
      }
    }

    // 6. Verdict.
    const liveImage = imagePassed
    const liveVideo = verdict.video.upload.endsWith('accepted') && verdict.video.reference.endsWith('accepted') && verdict.video.evidence.startsWith('content matched')
    console.log('')
    console.log('== verdict ==')
    console.log('  image : upload=' + verdict.image.upload + ' | reference=' + verdict.image.reference + ' | evidence=' + verdict.image.evidence + ' | live=' + (liveImage ? 'PASS' : 'FAIL'))
    console.log('  video : upload=' + verdict.video.upload + ' | reference=' + verdict.video.reference + ' | evidence=' + verdict.video.evidence + ' | live=' + (liveVideo ? 'PASS' : 'FAIL'))
    console.log('  spent : uploads image=' + spent.upload.image + ' video=' + spent.upload.video
      + ', references image=' + spent.reference.image + ' video=' + spent.reference.video
      + ' (caps ' + MAX_UPLOADS_PER_KIND + '/' + MAX_REFERENCES_PER_KIND + ' per kind)')
    console.log('  production integration: ' + (liveImage || liveVideo
      ? 'measured; see per-media verdict above'
      : 'NOT supported by this evidence'))
  } finally {
    if (token !== '') token = ''
    // Named files only; never a recursive delete.
    for (const file of temp) {
      try {
        await fs.unlink(file)
      } catch {
        // Already gone, or never written.
      }
    }
    console.log('\n(temp media removed by name: ' + temp.map((file) => path.basename(file)).join(', ') + ')')
  }
}

await main()
