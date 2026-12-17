import { useCallback, useEffect, useRef, useState } from 'react'
import { doc, onSnapshot, runTransaction, setDoc, deleteDoc } from 'firebase/firestore'
import { db, firebaseEnabled } from './firebase.js'
import { loadStore, saveStore, clearStore, normalizeStore, createRun } from './storage/storage.js'

const WRITE_DEBOUNCE_MS = 600

/**
 * Persistence for the whole store ({ activeRunId, runs }).
 * - Signed in (Firebase enabled): live-synced to Firestore users/{uid}.
 * - Otherwise: localStorage.
 *
 * Exposes the active run plus actions that operate on it, and run management
 * (create / select / rename / delete).
 */
export function useStore(user) {
  const [store, setStore] = useState(() => normalizeStore(null))
  const [ready, setReady] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false) // last cloud write was rejected
  const [cloudUnavailable, setCloudUnavailable] = useState(false) // signed in, save not loaded
  const [attempt, setAttempt] = useState(0) // bump to restart the subscription

  const cloud = Boolean(user && firebaseEnabled)
  const storeRef = useRef(store) // always-current snapshot for debounced writes
  const writeTimer = useRef(null)
  const loadedUid = useRef(null) // whose cloud save is loaded; no writes until it is
  const unsaved = useRef(false) // edits made here that the server hasn't confirmed
  const deletingRef = useRef(false) // true while "Delete my data" is wiping the cloud doc

  const applyStore = useCallback((next) => {
    storeRef.current = next
    setStore(next)
  }, [])

  // Write one specific store to one specific user's doc. If it fails, the edits
  // stay on screen (`unsaved` stays set, so snapshots can't revert them) and
  // the next edit tries again.
  const writeCloud = useCallback((uid, payload) => {
    writeTimer.current = null
    let write
    try {
      write = setDoc(doc(db, 'users', uid), payload)
    } catch (e) {
      write = Promise.reject(e) // setDoc throws synchronously on invalid data
    }
    write.then(
      () => {
        if (storeRef.current !== payload) return // a newer edit is still on its way
        unsaved.current = false
        setSaveFailed(false)
        setSyncing(false)
      },
      (e) => {
        console.error('Cloud save failed:', e)
        if (loadedUid.current !== uid) return
        setSaveFailed(true)
        setSyncing(false)
      },
    )
  }, [])

  // Load (local) or subscribe (cloud) whenever the signed-in user changes.
  //
  // The cloud doc is the player's only copy, so the rule here is: never write
  // to it until the *server* has told us what is in it. When the connection
  // fails, Firestore still delivers a snapshot, with exists() === false and
  // metadata.fromCache === true. That means "don't know", not "no save".
  useEffect(() => {
    setReady(false)
    setCloudUnavailable(false)
    setSaveFailed(false)
    setSyncing(false)
    loadedUid.current = null
    unsaved.current = false
    deletingRef.current = false

    if (!cloud) {
      applyStore(loadStore())
      setReady(true)
      return undefined
    }

    const uid = user.uid
    const ref = doc(db, 'users', uid)
    let seeding = false
    let cancelled = false

    const unavailable = (why) => {
      if (cancelled) return
      console.error('Could not load the cloud save:', why)
      setCloudUnavailable(true)
    }
    const loaded = (next) => {
      loadedUid.current = uid
      applyStore(next)
      setCloudUnavailable(false)
      setReady(true)
    }

    // A new account: start its save from this browser's signed-out run. The
    // transaction needs the server and re-checks that no save exists there.
    const seed = async () => {
      seeding = true
      try {
        const local = loadStore()
        const next = await runTransaction(db, async (tx) => {
          const snap = await tx.get(ref)
          if (snap.exists()) return normalizeStore(snap.data())
          tx.set(ref, local)
          return local
        })
        if (!cancelled && loadedUid.current !== uid) loaded(next)
      } catch (e) {
        unavailable(e)
      } finally {
        seeding = false
      }
    }

    const unsub = onSnapshot(
      ref,
      // Metadata changes are needed to hear "still missing, and now the server
      // agrees" after an offline start.
      { includeMetadataChanges: true },
      (snap) => {
        if (deletingRef.current) {
          // "Delete my data" is wiping the doc: show a clean empty store and do
          // NOT re-seed a replacement.
          if (!snap.exists()) loaded(normalizeStore(null))
        } else if (snap.exists()) {
          // Don't let an older snapshot revert edits that haven't saved yet.
          if (!unsaved.current) loaded(normalizeStore(snap.data()))
        } else if (snap.metadata.fromCache) {
          if (loadedUid.current !== uid) unavailable('offline')
        } else if (loadedUid.current === uid) {
          // Deleted from another tab or device: don't bring it back.
          if (!unsaved.current) loaded(normalizeStore(null))
        } else if (!seeding) {
          seed()
        }
      },
      unavailable, // the listener is dead after an error; retryCloud restarts it
    )
    return () => {
      cancelled = true
      unsub()
      // Send any edit still waiting on the debounce to the user it belongs to.
      if (writeTimer.current) {
        clearTimeout(writeTimer.current)
        writeCloud(uid, storeRef.current)
      }
    }
  }, [cloud, user?.uid, attempt, applyStore, writeCloud])

  const retryCloud = useCallback(() => setAttempt((n) => n + 1), [])

  const scheduleWrite = useCallback(() => {
    if (cloud) {
      const uid = user.uid
      unsaved.current = true
      setSyncing(true)
      if (writeTimer.current) clearTimeout(writeTimer.current)
      writeTimer.current = setTimeout(() => writeCloud(uid, storeRef.current), WRITE_DEBOUNCE_MS)
    } else {
      saveStore(storeRef.current)
    }
  }, [cloud, user?.uid, writeCloud])

  // Commit a whole new store: update ref synchronously, then persist.
  const commit = useCallback(
    (next) => {
      if (cloud && loadedUid.current !== user.uid) return // see the load effect
      storeRef.current = next
      setStore(next)
      scheduleWrite()
    },
    [cloud, user?.uid, scheduleWrite],
  )

  const updateActiveRun = useCallback(
    (fn) => {
      const cur = storeRef.current
      const active = cur.runs[cur.activeRunId]
      if (!active) return
      const nextRun = fn(active)
      commit({ ...cur, runs: { ...cur.runs, [cur.activeRunId]: nextRun } })
    },
    [commit],
  )

  // --- active-run mutations ---
  const mutateChampions = useCallback(
    (fn) => updateActiveRun((run) => ({ ...run, champions: fn(run.champions) })),
    [updateActiveRun],
  )
  const setCompletionMode = useCallback(
    (mode) => updateActiveRun((run) => ({ ...run, completionMode: mode })),
    [updateActiveRun],
  )
  const setClassFilter = useCallback(
    (classFilter) => updateActiveRun((run) => ({ ...run, classFilter })),
    [updateActiveRun],
  )
  const resetActiveRun = useCallback(
    () => updateActiveRun((run) => ({ ...run, champions: {} })),
    [updateActiveRun],
  )

  // --- run management ---
  const selectRun = useCallback(
    (id) => {
      const cur = storeRef.current
      if (!cur.runs[id] || id === cur.activeRunId) return
      commit({ ...cur, activeRunId: id })
    },
    [commit],
  )
  const addRun = useCallback(
    (name, opts) => {
      const cur = storeRef.current
      const run = createRun(name, opts)
      commit({ ...cur, activeRunId: run.id, runs: { ...cur.runs, [run.id]: run } })
      return run.id
    },
    [commit],
  )
  const renameRun = useCallback(
    (id, name) => {
      const cur = storeRef.current
      if (!cur.runs[id]) return
      commit({ ...cur, runs: { ...cur.runs, [id]: { ...cur.runs[id], name } } })
    },
    [commit],
  )
  const deleteRun = useCallback(
    (id) => {
      const cur = storeRef.current
      if (!cur.runs[id]) return
      const runs = { ...cur.runs }
      delete runs[id]
      let activeRunId = cur.activeRunId
      if (activeRunId === id) activeRunId = Object.keys(runs)[0]
      if (!activeRunId) {
        const r = createRun()
        runs[r.id] = r
        activeRunId = r.id
      }
      commit({ ...cur, activeRunId, runs })
    },
    [commit],
  )

  const setRiotAccount = useCallback(
    (riotAccount) => commit({ ...storeRef.current, riotAccount }),
    [commit],
  )

  // Permanently delete all of the user's stored data. Wipes local storage and,
  // when signed in, deletes the Firestore doc (must run while authenticated —
  // security rules allow deleting only your own doc). Callers typically sign the
  // user out afterward.
  const deleteAccountData = useCallback(async () => {
    if (writeTimer.current) clearTimeout(writeTimer.current) // cancel any pending write
    writeTimer.current = null
    unsaved.current = false
    clearStore()
    if (cloud) {
      deletingRef.current = true
      try {
        await deleteDoc(doc(db, 'users', user.uid))
      } catch (e) {
        deletingRef.current = false
        throw e
      }
    } else {
      applyStore(normalizeStore(null))
    }
  }, [cloud, user?.uid, applyStore])

  const activeRun = store.runs[store.activeRunId] ?? null
  const runList = Object.values(store.runs).sort((a, b) => a.createdAt - b.createdAt)

  return {
    activeRun,
    activeRunId: store.activeRunId,
    runList,
    riotAccount: store.riotAccount ?? null,
    selectRun,
    addRun,
    renameRun,
    deleteRun,
    setRiotAccount,
    mutateChampions,
    setCompletionMode,
    setClassFilter,
    resetActiveRun,
    deleteAccountData,
    ready,
    syncing,
    saveFailed,
    cloudUnavailable,
    retryCloud,
  }
}
