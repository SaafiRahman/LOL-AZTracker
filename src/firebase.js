// Firebase initialization. Reads config from Vite env vars (see .env.example).
//
// The whole app degrades gracefully if Firebase isn't configured: `firebaseEnabled`
// is false, and the storage layer falls back to localStorage-only. Analytics is
// intentionally not initialized — not needed for the tracker.

import { initializeApp } from 'firebase/app'
import {
  initializeAuth,
  browserLocalPersistence,
  indexedDBLocalPersistence,
  browserPopupRedirectResolver,
  GoogleAuthProvider,
} from 'firebase/auth'
import { getFirestore } from 'firebase/firestore'

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
}

export const firebaseEnabled = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId)

let auth = null
let db = null
let googleProvider = null

if (firebaseEnabled) {
  const app = initializeApp(firebaseConfig)
  // localStorage first: Firebase's IndexedDB persistence refuses to save while
  // the page is hidden, which is exactly when the Google popup covers it (phones,
  // full-screen windows), so sign-in failed with "Database is closing/hidden".
  // IndexedDB stays in the list so anyone already signed in there is carried over.
  auth = initializeAuth(app, {
    persistence: [browserLocalPersistence, indexedDBLocalPersistence],
    popupRedirectResolver: browserPopupRedirectResolver,
  })
  db = getFirestore(app)
  googleProvider = new GoogleAuthProvider()
}

export { auth, db, googleProvider }
