import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { handleMatches } from './server/riot.js'

// Dev-only proxy for the Riot API. Runs inside the Vite dev server so the secret
// RIOT_API_KEY (a non-VITE_ env var) never reaches the browser bundle. In
// production api/riot/matches.js runs the same handler as a serverless function.
function riotDevApi(env) {
  return {
    name: 'riot-dev-api',
    configureServer(server) {
      server.middlewares.use('/api/riot/matches', async (req, res) => {
        const query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
        const { status, body } = await handleMatches(query, env.RIOT_API_KEY)
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '') // '' prefix → also loads non-VITE_ vars
  return {
    plugins: [react(), riotDevApi(env)],
  }
})
