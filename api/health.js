// Vercel function for /api/health. The app asks this before offering AI.
import { aiReady } from '../server/aiHosted.mjs'

export default function handler(req, res) {
  res.setHeader('content-type', 'application/json')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify({ ok: true, openai: aiReady(), paymentMode: process.env.VITE_PAYMENT_MODE || 'free' }))
}
