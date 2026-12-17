// Automatic per-run backups in this browser, so a bad save, a reset or a deleted
// run can be undone. Kept apart from the store itself and never synced.
//
// Shape: { [owner]: [{ runId, day, savedAt, games, won, run }] }, where owner is
// the signed-in uid or 'local'. Each run keeps its last few days plus its fullest
// copy, so a run that suddenly shrinks can't push the good copy out.

import { toISODate } from '../util.js'

const KEY = 'az-tracker:backups:v1'
const DAYS_PER_RUN = 3
const MAX_CHARS = 1_500_000 // leave most of the ~5MB quota to the store

function readAll() {
  try {
    const all = JSON.parse(localStorage.getItem(KEY))
    return all && typeof all === 'object' ? all : {}
  } catch {
    return {}
  }
}

function writeAll(all) {
  // Over budget or over quota: drop the oldest copies until it fits.
  for (;;) {
    const entries = Object.values(all).flat()
    if (!entries.length) {
      localStorage.removeItem(KEY)
      return
    }
    const json = JSON.stringify(all)
    if (json.length <= MAX_CHARS) {
      try {
        localStorage.setItem(KEY, json)
        return
      } catch {
        // fall through and shrink
      }
    }
    const oldest = entries.reduce((a, b) => (b.savedAt < a.savedAt ? b : a))
    for (const owner of Object.keys(all)) all[owner] = all[owner].filter((b) => b !== oldest)
  }
}

const gameCount = (run) => Object.values(run.champions).reduce((n, e) => n + e.games.length, 0)

// Newest first; the fullest copy always survives.
function prune(list) {
  const sorted = [...list].sort((a, b) => b.savedAt - a.savedAt)
  const fullest = sorted.reduce((a, b) => (b.games > a.games ? b : a))
  return sorted.filter((b, i) => i < DAYS_PER_RUN || b === fullest)
}

export function saveBackups(owner, store, now = Date.now()) {
  try {
    const all = readAll()
    let list = all[owner] ?? []
    let changed = false
    const day = toISODate(now)
    for (const run of Object.values(store.runs)) {
      const games = gameCount(run)
      if (!games) continue
      const mine = list.filter((b) => b.runId === run.id)
      const json = JSON.stringify(run)
      if (mine.some((b) => JSON.stringify(b.run) === json)) continue
      const won = Object.values(run.champions).filter((e) => e.games.some((g) => g.result === 'win')).length
      const fullest = mine.reduce((a, b) => (a && a.games >= b.games ? a : b), null)
      // One copy per day, unless today's earlier copy is fuller than this one.
      const kept = mine.filter((b) => b.day !== day || (b === fullest && b.games > games))
      const next = prune([...kept, { runId: run.id, day, savedAt: now, games, won, run }])
      list = [...list.filter((b) => b.runId !== run.id), ...next]
      changed = true
    }
    if (changed) writeAll({ ...all, [owner]: list })
  } catch {
    // Backups are best-effort and must never get in the way of the app.
  }
}

export function listBackups(owner) {
  return [...(readAll()[owner] ?? [])].sort((a, b) => b.savedAt - a.savedAt)
}

export function clearBackups(...owners) {
  try {
    const all = readAll()
    for (const owner of owners) delete all[owner]
    writeAll(all)
  } catch {
    // ignore
  }
}
