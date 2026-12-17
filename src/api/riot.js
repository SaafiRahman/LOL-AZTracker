// Client for our Riot proxy (/api/riot/*). The proxy holds the API key; this
// just calls it and turns Riot's HTTP statuses into friendly messages.

// Regional routes the user picks from.
export const RIOT_REGIONS = [
  { key: 'americas', label: 'Americas (NA, BR, LATAM)' },
  { key: 'europe', label: 'Europe (EUW, EUNE, TR, RU)' },
  { key: 'asia', label: 'Asia (KR, JP)' },
  { key: 'sea', label: 'SEA (OCE, SG, TW, VN)' },
]

// Queue filters, used two ways:
//   • "Last N" mode → `fetchParams` narrows Riot's match-ids endpoint (single
//     stable queue id, or `type=normal` which Riot merges chronologically), and
//     `keep` filters the fetched games by `gameMode` ('CLASSIC' = Summoner's
//     Rift, 'ARAM', 'CHERRY' = Arena).
//   • "By date" mode → `queues` lists the exact queue ids to page through, so we
//     only spend match-detail fetches on games that count (no wasted Arena reads
//     for an SR filter). Empty = all queues.
export const QUEUE_FILTERS = [
  { key: 'all', label: 'All queues', queues: [], fetchParams: {}, keep: () => true },
  { key: 'ranked_solo', label: 'Ranked Solo/Duo', queues: [420], fetchParams: { queue: 420 }, keep: (g) => g.queueId === 420 },
  { key: 'ranked_flex', label: 'Ranked Flex', queues: [440], fetchParams: { queue: 440 }, keep: (g) => g.queueId === 440 },
  { key: 'normal_sr', label: "Normal (Summoner's Rift)", queues: [400, 430, 480, 490], fetchParams: { type: 'normal' }, keep: (g) => [400, 430, 480, 490].includes(g.queueId) },
  { key: 'aram', label: 'ARAM', queues: [450], fetchParams: { queue: 450 }, keep: (g) => g.gameMode === 'ARAM' },
  // Arena queue ids drift across seasons, so date mode pages by `type: normal`
  // (which Riot merges) and `keep` picks out Arena (gameMode CHERRY).
  { key: 'arena', label: 'Arena', queues: [], dateType: 'normal', fetchParams: { type: 'normal' }, keep: (g) => g.gameMode === 'CHERRY' },
]

// Messages are written for players. Key and server problems are on our side,
// so players get a reassuring "try later"; the developer detail is only shown
// in local development.
const DEV = import.meta.env.DEV
const UNAVAILABLE = 'Importing from Riot is unavailable right now. Your run is safe; try again later or log games by hand.'

function messageForStatus(status, fallback) {
  switch (status) {
    case 400:
      return 'Riot didn’t accept that Riot ID. Check the name, tag, and region.'
    case 401:
    case 403:
      return DEV
        ? 'Riot rejected the API key: it has likely expired (dev keys last 24h). Regenerate it at developer.riotgames.com, update RIOT_API_KEY in .env, and restart the dev server.'
        : UNAVAILABLE
    case 404:
      return 'No Riot account found with that ID. Double-check the name, tag, and region.'
    case 429:
      return 'Riot is getting a lot of requests right now. Wait a minute and try again.'
    default:
      return DEV ? fallback || `Riot API error (${status}).` : UNAVAILABLE
  }
}

// One request to the proxy. Throws an Error with a player-facing message, plus
// `status` and `retryAfter` (seconds) so src/importer.js can decide what to do.
export async function callProxy(params) {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') search.set(k, String(v))
  let res
  try {
    res = await fetch(`/api/riot/matches?${search}`)
  } catch {
    throw new Error(
      DEV
        ? 'Could not reach the import server. Is the dev server running?'
        : 'Couldn’t reach the import server. Check your connection and try again.',
    )
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const status = data.status || res.status
    const err = new Error(messageForStatus(status, data.error))
    err.status = status
    err.retryAfter = data.retryAfter
    throw err
  }
  return data
}
