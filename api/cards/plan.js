// Vercel function for /api/cards/plan. The work lives in server/aiHosted.mjs and server/ai.mjs.
import { handlePlan } from '../../server/aiHosted.mjs'

export default function handler(req, res) { return handlePlan(req, res) }
