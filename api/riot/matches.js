// Vercel serverless function — the production counterpart of the Vite dev
// middleware in vite.config.js. Both just call handleMatches in server/riot.js.
//
// RIOT_API_KEY is read from the Vercel environment (server-side only — it has no
// VITE_ prefix, so it is never bundled into the browser).

import { handleMatches } from '../../server/riot.js'

export default async function handler(req, res) {
  const { status, body } = await handleMatches(req.query || {}, process.env.RIOT_API_KEY)
  return res.status(status).json(body)
}
