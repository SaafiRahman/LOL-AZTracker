import { callProxy } from './api/riot.js'

// Drives an import as many small requests: list the match ids, then fetch the
// new ones in batches, handing each batch over as it arrives. An import of any
// length works, and whatever arrived before a failure is already saved.

const BATCH = 20
const MAX_WAITS = 8 // rate-limit waits in a row with nothing fetched in between
const RETRY_DELAYS = [2, 6, 15] // seconds, for server and network hiccups

const matchNumber = (id) => Number(id.slice(id.lastIndexOf('_') + 1)) || 0

// Put a Riot game in its chronological place (match numbers only go up), so
// filling in older games keeps "won on game N" right. Hand-logged games stay put.
export function insertGame(games, game) {
  const n = matchNumber(game.matchId)
  const at = games.findIndex((g) => g.matchId && matchNumber(g.matchId) > n)
  return at === -1 ? [...games, game] : [...games.slice(0, at), game, ...games.slice(at)]
}

const sleepFor = (seconds, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, seconds * 1000)
    signal?.addEventListener('abort', done)
  })

/**
 * @param opts      options from importPlan.js
 * @param known     Set of match ids already logged; never fetched again
 * @param onGames   called with each batch; return false to stop the import
 * @param onStatus  { phase: 'listing' | 'fetching' | 'waiting', done, total, seconds }
 * @returns { skipped, stopped }
 */
export async function importGames({ opts, known, signal, onGames, onStatus, call = callProxy, sleep = sleepFor }) {
  const { region } = opts
  let done = 0
  let total = 0
  let waits = 0
  let failures = 0

  // One request, retried through rate limits and hiccups. Null once stopped.
  const request = async (params) => {
    while (!signal?.aborted) {
      try {
        const data = await call({ region, ...params })
        failures = 0
        return data
      } catch (e) {
        if (e.status === 429 && waits < MAX_WAITS) await wait(e.retryAfter)
        else if ((!e.status || e.status >= 500) && failures < RETRY_DELAYS.length) {
          await sleep(RETRY_DELAYS[failures++], signal)
        } else throw e
      }
    }
    return null
  }
  const wait = async (retryAfter) => {
    waits += 1
    const seconds = Math.min(Math.max(retryAfter || 10, 1), 130) + 1
    onStatus({ phase: 'waiting', done, total, seconds })
    await sleep(seconds, signal)
  }

  onStatus({ phase: 'listing', done, total })
  const params = { step: 'ids', gameName: opts.gameName, tagLine: opts.tagLine }
  if (opts.mode === 'date') {
    Object.assign(params, { range: 'date', startTime: opts.startTime, endTime: opts.endTime, type: opts.type })
    if (opts.queues?.length) params.queues = opts.queues.join(',')
  } else {
    Object.assign(params, { count: opts.count, ...opts.fetchParams })
  }
  const list = await request(params)
  if (!list) return { skipped: 0, stopped: true }

  // Oldest first: if this stops early, "Import new games" picks up from there.
  const todo = list.ids.filter((id) => !known.has(id)).sort((a, b) => matchNumber(a) - matchNumber(b))
  const skipped = list.ids.length - todo.length
  total = todo.length

  while (todo.length) {
    if (signal?.aborted) return { skipped, stopped: true }
    onStatus({ phase: 'fetching', done, total })
    const ids = todo.splice(0, BATCH)
    const data = await request({ step: 'games', puuid: list.puuid, ids: ids.join(',') })
    if (!data) return { skipped, stopped: true }
    todo.unshift(...data.pending.sort((a, b) => matchNumber(a) - matchNumber(b)))
    done += ids.length - data.pending.length
    waits = 0
    const games = opts.keep ? data.games.filter(opts.keep) : data.games
    if (onGames(games.sort((a, b) => matchNumber(a.matchId) - matchNumber(b.matchId))) === false) {
      return { skipped, stopped: true }
    }
    if (data.pending.length) await wait(data.retryAfter)
  }
  return { skipped, stopped: false }
}
