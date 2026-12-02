// AI planning on Vercel. Functions keep nothing between requests, so the daily limits that bound the
// OpenAI bill live in Redis, the same one the Stats panel uses. Without Redis, AI stays switched off.
import { gunzipSync } from 'node:zlib'
import { planWithOpenAI, setAiHooks } from './ai.mjs'
import { store } from './stats.mjs'

const env = process.env
const limits = {
  requests: Number(env.AI_DAILY_PLAN_LIMIT || 200),
  costUsd: Number(env.AI_DAILY_COST_CAP_USD || 20),
  concurrent: Number(env.AI_MAX_CONCURRENT || 4),
  perMinute: 8
}
// Raw upload size Vercel accepts, and what a compressed chat may grow back to.
const MAX_UPLOAD = 4_400_000
const MAX_BODY = 8_000_000
const day = () => new Date().toISOString().slice(0, 10)

export const aiReady = () => Boolean(env.OPENAI_API_KEY && env.REDIS_URL)

async function notify(text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: String(text).slice(0, 4000) }) }).catch(() => {})
}

/** Alerts once per type per day, so a busy day does not flood the chat. */
async function alert(type, detail) {
  console.error('alert', type, String(detail).slice(0, 240))
  const key = `ai:alert:${day()}:${type}`
  if (await store()?.set(key, '1', 'EX', 2 * 86_400, 'NX')) await notify(`Chat Wrapped alert\n${type}\n${String(detail).slice(0, 500)}`)
}

setAiHooks({
  alert: (type, detail) => { void alert(type, detail) },
  async record({ tokensIn, tokensOut, cost }) {
    const prefix = `ai:day:${day()}`
    await store()?.multi().incrbyfloat(`${prefix}:cost`, cost).incrby(`${prefix}:tokens_in`, tokensIn).incrby(`${prefix}:tokens_out`, tokensOut).expire(`${prefix}:cost`, 40 * 86_400).exec()
  }
})

class Refused extends Error { constructor(status, message) { super(message); this.status = status } }

async function readPayload(req) {
  const chunks = []; let size = 0
  for await (const chunk of req) { size += chunk.length; if (size > MAX_UPLOAD) throw new Refused(413, 'A-413: This chat is too big to send to AI.'); chunks.push(chunk) }
  let raw = Buffer.concat(chunks)
  if (!raw.length && req.body) raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body))
  if (req.headers['x-body-encoding'] === 'gzip') raw = gunzipSync(raw, { maxOutputLength: MAX_BODY })
  return JSON.parse(raw.toString('utf8') || '{}')
}

/** Runs one plan inside the per-visitor, per-day and at-once limits. */
async function withinLimits(sender, work) {
  const db = store()
  const minute = `ai:rate:${sender}:${Math.floor(Date.now() / 60_000)}`
  const today = `ai:day:${day()}`
  const [[, sent], , [, requests], [, spent]] = await db.multi().incr(minute).expire(minute, 90).incr(`${today}:requests`).get(`${today}:cost`).exec()
  await db.expire(`${today}:requests`, 40 * 86_400)
  if (sent > limits.perMinute) throw new Refused(429, 'A-429: Too many tries. Wait a minute and try again.')
  if (requests > limits.requests || Number(spent ?? 0) >= limits.costUsd) {
    void alert('ai_daily_cap', `${requests} requests, $${Number(spent ?? 0).toFixed(2)}`)
    throw new Refused(429, 'A-429: AI planning has reached today’s limit.')
  }
  const [[, active]] = await db.multi().incr('ai:active').expire('ai:active', 330).exec()
  try {
    if (active > limits.concurrent) throw new Refused(429, 'A-429: AI planning is busy. Try again shortly.')
    return await work()
  } finally { await db.decr('ai:active') }
}

export async function handlePlan(req, res) {
  const reply = (status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(body)) }
  if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' })
  if (!aiReady()) return reply(503, { error: 'A-500: AI is not set up on this server.' })
  try {
    const sender = String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? 'unknown').split(',')[0].trim()
    const payload = await readPayload(req)
    return reply(200, await withinLimits(sender, () => planWithOpenAI(payload)))
  } catch (error) {
    console.error('plan', error instanceof Error ? error.message : error)
    return reply(error instanceof Refused ? error.status : 400, { error: error instanceof Error ? error.message : 'bad_request' })
  }
}
