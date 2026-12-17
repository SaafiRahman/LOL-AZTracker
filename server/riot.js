// Portable Riot API client — SERVER-SIDE ONLY (needs the secret API key).
//
// Shared by the Vite dev middleware (vite.config.js) and the Vercel function
// (api/riot/matches.js). Imports run as many short requests driven by the
// browser (see src/importer.js), so no single request can hit the function's
// time limit:
//   step=ids    → every match id in the range, plus the account's puuid
//   step=games  → details for up to MAX_BATCH of those ids
// When Riot rate-limits us we never sleep here; we report how long to wait.

// Riot *regional routes*. `region` comes from the request and becomes part of
// the hostname our API key is sent to, so only these exact values are allowed.
const REGIONS = new Set(['americas', 'europe', 'asia', 'sea'])
const host = (region) => `https://${region}.api.riotgames.com`
// Account-V1 isn't served on `sea`; any other region can look up any account.
const accountHost = (region) => host(region === 'sea' ? 'asia' : region)

const MATCH_ID = /^[A-Z0-9]{2,5}_\d{1,15}$/
const MAX_BATCH = 20
const MAX_IDS = 2000
const CONCURRENCY = 5

function httpError(status, message, retryAfter) {
  const e = new Error(message)
  e.status = status
  if (retryAfter) e.retryAfter = retryAfter
  return e
}

async function riotGet(url, apiKey) {
  const res = await fetch(url, { headers: { 'X-Riot-Token': apiKey } })
  if (res.status === 429) {
    throw httpError(429, 'Riot API rate limit reached', Number(res.headers.get('Retry-After')) || 10)
  }
  if (!res.ok) throw httpError(res.status, `Riot API responded ${res.status}`)
  return res.json()
}

async function resolvePuuid({ apiKey, region, gameName, tagLine }) {
  const account = await riotGet(
    `${accountHost(region)}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`,
    apiKey,
  )
  return account.puuid
}

async function listMatchIds({ apiKey, region, puuid, count, queues, type, startTime, endTime }) {
  const url = (params) =>
    `${host(region)}/lol/match/v5/matches/by-puuid/${encodeURIComponent(puuid)}/ids?${new URLSearchParams(params)}`
  // Page by exact queue id, or by a `type` Riot merges across its queues (for
  // modes like Arena whose queue ids drift across seasons), or everything.
  const sources = queues.length ? queues.map((queue) => ({ queue })) : [type ? { type } : {}]
  const range = {}
  if (startTime) range.startTime = startTime
  if (endTime) range.endTime = endTime

  const ids = new Set()
  for (const source of sources) {
    if (count) {
      for (const id of await riotGet(url({ ...source, start: 0, count }), apiKey)) ids.add(id)
      continue
    }
    for (let start = 0; ids.size < MAX_IDS; start += 100) {
      const page = await riotGet(url({ ...source, ...range, start, count: 100 }), apiKey)
      for (const id of page) ids.add(id)
      if (page.length < 100) break
    }
  }
  return [...ids]
}

// A match as a compact game record for this player, or null if it shouldn't count.
function toGame(match, matchId, puuid) {
  const me = match.info?.participants?.find((p) => p.puuid === puuid)
  if (!me) return null
  // Skip remakes: an early surrender means the game was cancelled (someone didn't
  // connect / the /remake vote passed), so it counts as neither a win nor a loss.
  if (me.gameEndedInEarlySurrender) return null
  const gameMode = match.info?.gameMode
  // In Arena (CHERRY), Riot's `win` flag marks a *top-half* finish, not 1st. For
  // the "get 1st with every champion" Arena run, only a 1st-place placement counts.
  const win = gameMode === 'CHERRY' ? me.placement === 1 : !!me.win
  return {
    matchId,
    championName: me.championName,
    win,
    placement: me.placement ?? null,
    kills: me.kills,
    deaths: me.deaths,
    assists: me.assists,
    queueId: match.info?.queueId,
    gameMode,
    date: match.info?.gameEndTimestamp ?? match.info?.gameCreation ?? null,
  }
}

// Fetch details for a batch. Ids we couldn't get to come back in `pending`, so
// a rate limit partway through never throws away the games already fetched.
async function fetchGames({ apiKey, region, puuid, ids }) {
  const queue = [...ids]
  const pending = []
  const games = []
  let error = null
  const worker = async () => {
    while (queue.length && !error) {
      const id = queue.shift()
      try {
        const game = toGame(await riotGet(`${host(region)}/lol/match/v5/matches/${id}`, apiKey), id, puuid)
        if (game) games.push(game)
      } catch (e) {
        if (e.status === 404) continue // listed by Riot but no longer available
        pending.push(id)
        error = error ?? e
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  pending.push(...queue)
  if (error && pending.length === ids.length) throw error
  return { games, pending, retryAfter: error?.retryAfter ?? null }
}

/** Handle one /api/riot/matches request. Returns { status, body }. */
export async function handleMatches(q, apiKey) {
  try {
    if (!apiKey) throw httpError(500, 'Server is missing RIOT_API_KEY — add it to .env and restart the dev server.')
    const { region, gameName, tagLine, step } = q
    if (!REGIONS.has(region)) throw httpError(400, 'Unknown region')

    if (step === 'games') {
      const ids = String(q.ids || '').split(',').filter(Boolean)
      if (!q.puuid || !ids.length || ids.length > MAX_BATCH || !ids.every((id) => MATCH_ID.test(id))) {
        throw httpError(400, 'Bad puuid or match ids')
      }
      return { status: 200, body: await fetchGames({ apiKey, region, puuid: String(q.puuid), ids }) }
    }

    if (!gameName || !tagLine) throw httpError(400, 'Missing gameName or tagLine')
    const puuid = await resolvePuuid({ apiKey, region, gameName, tagLine })
    const ids = await listMatchIds({
      apiKey,
      region,
      puuid,
      count: q.range === 'date' ? null : Math.min(Math.max(Number(q.count) || 20, 1), 100),
      queues: String(q.queues || q.queue || '').split(',').map(Number).filter((n) => n > 0),
      type: q.type,
      startTime: q.startTime,
      endTime: q.endTime,
    })
    if (step === 'ids') return { status: 200, body: { puuid, ids } }

    // No step: a tab still running the version from before batched imports. Give
    // it one capped response in the old shape.
    const first = ids.slice(0, 60)
    const { games } = first.length ? await fetchGames({ apiKey, region, puuid, ids: first }) : { games: [] }
    const kept = q.keepMode ? games.filter((g) => g.gameMode === q.keepMode) : games
    return { status: 200, body: { puuid, games: kept, totalFound: ids.length, truncated: ids.length > first.length } }
  } catch (e) {
    const status = e.status || 500
    return { status, body: { error: e.message, status, retryAfter: e.retryAfter } }
  }
}
