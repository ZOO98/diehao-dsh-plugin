#!/usr/bin/env node
/**
 * On-demand (scale-to-zero) lazy proxy for dsh-diehao-bridge.
 *
 * Keeps only a ~25 MB Node.js HTTP/SSE listener alive on LISTEN_PORT (default 18790).
 * Spawns the full DSH runtime (~250-300 MB) ONLY when a real API request arrives,
 * streams the response transparently, and terminates the DSH process tree after
 * IDLE_TIMEOUT_SEC seconds of inactivity (default 300s = 5 min).
 *
 * GET /health answers instantly WITHOUT waking DSH (unless ?wake=1 is passed).
 */

import http from 'node:http'
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const LISTEN_HOST = process.env.DSH_LAZY_HOST || '127.0.0.1'
const LISTEN_PORT = Number(process.env.DSH_LAZY_PORT || process.env.DSH_DIEHAO_BRIDGE_PORT || 18790)
const BACKEND_PORT = Number(process.env.DSH_LAZY_BACKEND_PORT || 18792)
const WEB_PORT = Number(process.env.DSH_LAZY_WEB_PORT || 18793)
const IDLE_TIMEOUT_SEC = Math.max(30, Number(process.env.DSH_LAZY_IDLE_SECS || 300))
const STARTUP_TIMEOUT_MS = Math.max(10_000, Number(process.env.DSH_LAZY_STARTUP_MS || 90_000))

const NODE_EXE = process.env.DSH_LAZY_NODE_EXE || process.execPath
const DSH_BIN = process.env.DSH_LAZY_DSH_BIN || ''
const DSH_PATCH = process.env.DSH_LAZY_PATCH || ''
const DSH_CWD = process.env.DSH_LAZY_CWD || process.cwd()
const DSH_PROFILE = process.env.DSH_LAZY_PROFILE || 'web'
const OUT_LOG = process.env.DSH_LAZY_OUT_LOG || ''
const ERR_LOG = process.env.DSH_LAZY_ERR_LOG || ''

let child = null
let backendState = 'sleeping' // 'sleeping' | 'starting' | 'warm'
let backendStartedAt = 0
let lastActivityAt = 0
let inFlight = 0
let startingPromise = null
let lastBackendHealth = null
let lastWakeError = null

function log(msg) {
  const line = `[lazy-bridge ${new Date().toISOString()}] ${msg}`
  console.log(line)
}

function killProcessTree(proc) {
  if (!proc || proc.killed || !proc.pid) return
  const pid = proc.pid
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {})
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try { proc.kill('SIGTERM') } catch {}
    }
    setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL') } catch {}
    }, 3000).unref()
  }
}

function fetchBackendHealth(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: BACKEND_PORT, path: '/health', timeout: timeoutMs },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const parsed = JSON.parse(body)
              resolve(parsed)
              return
            } catch {}
          }
          resolve(null)
        })
      },
    )
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
  })
}

async function ensureBackendWarm() {
  lastActivityAt = Date.now()
  if (backendState === 'warm' && child && !child.killed) {
    const h = await fetchBackendHealth(1200)
    if (h && h.ok) {
      lastBackendHealth = h
      return h
    }
    log('backend health check missed while marked warm; respawning')
    killProcessTree(child)
    child = null
    backendState = 'sleeping'
  }

  if (startingPromise) {
    return startingPromise
  }

  startingPromise = (async () => {
    if (!DSH_BIN) {
      throw new Error('DSH_LAZY_DSH_BIN is not configured')
    }
    // Maybe an orphan backend is already alive on BACKEND_PORT
    const existing = await fetchBackendHealth(800)
    if (existing && existing.ok) {
      backendState = 'warm'
      backendStartedAt = Date.now()
      lastBackendHealth = existing
      return existing
    }

    backendState = 'starting'
    lastWakeError = null
    log(`waking DSH backend on 127.0.0.1:${BACKEND_PORT} (web=${WEB_PORT})`)

    const args = [DSH_BIN, '--profile', DSH_PROFILE]
    if (DSH_PATCH) {
      args.push('--patch', DSH_PATCH)
    }
    args.push('--host', '127.0.0.1', '--port', String(WEB_PORT), '--no-open')

    let outFd = 'ignore'
    let errFd = 'ignore'
    try {
      if (OUT_LOG) {
        fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true })
        outFd = fs.openSync(OUT_LOG, 'a')
      }
      if (ERR_LOG) {
        fs.mkdirSync(path.dirname(ERR_LOG), { recursive: true })
        errFd = fs.openSync(ERR_LOG, 'a')
      }
    } catch {}

    const spawnEnv = {
      ...process.env,
      DSH_DIEHAO_BRIDGE_PORT: String(BACKEND_PORT),
    }

    const proc = spawn(NODE_EXE, args, {
      cwd: DSH_CWD,
      env: spawnEnv,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    child = proc
    proc.on('exit', (code, signal) => {
      log(`DSH backend exited (code=${code}, signal=${signal})`)
      if (child === proc) {
        child = null
        backendState = 'sleeping'
        lastBackendHealth = null
      }
    })

    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (child !== proc || proc.exitCode !== null) {
        const err = new Error(`DSH backend exited during startup (code=${proc.exitCode})`)
        lastWakeError = err.message
        backendState = 'sleeping'
        throw err
      }
      const h = await fetchBackendHealth(1000)
      if (h && h.ok) {
        backendState = 'warm'
        backendStartedAt = Date.now()
        lastActivityAt = Date.now()
        lastBackendHealth = h
        log(`DSH backend warm in ${Math.round((Date.now() - (deadline - STARTUP_TIMEOUT_MS)) / 100) / 10}s`)
        return h
      }
      await new Promise((r) => setTimeout(r, 350))
    }

    killProcessTree(proc)
    child = null
    backendState = 'sleeping'
    const err = new Error(`Timed out waiting for DSH backend startup (${STARTUP_TIMEOUT_MS}ms)`)
    lastWakeError = err.message
    throw err
  })().finally(() => {
    startingPromise = null
  })

  return startingPromise
}

function sleepBackendIfIdle() {
  if (backendState !== 'warm' || !child || inFlight > 0) return
  const idleMs = Date.now() - lastActivityAt
  if (idleMs >= IDLE_TIMEOUT_SEC * 1000) {
    log(`idle for ${Math.round(idleMs / 1000)}s (>= ${IDLE_TIMEOUT_SEC}s); putting DSH backend to sleep`)
    const proc = child
    child = null
    backendState = 'sleeping'
    lastBackendHealth = null
    killProcessTree(proc)
  }
}

setInterval(sleepBackendIfIdle, 15_000).unref()

function proxyRequest(req, res, bodyBuf) {
  const headers = { ...req.headers }
  headers.host = `127.0.0.1:${BACKEND_PORT}`
  if (bodyBuf) {
    headers['content-length'] = String(bodyBuf.length)
    delete headers['transfer-encoding']
  }

  const upstreamReq = http.request(
    {
      host: '127.0.0.1',
      port: BACKEND_PORT,
      method: req.method,
      path: req.url,
      headers,
      timeout: 360_000,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
      upstreamRes.on('data', () => {
        lastActivityAt = Date.now()
      })
      upstreamRes.pipe(res)
      upstreamRes.on('end', () => {
        lastActivityAt = Date.now()
      })
    },
  )

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: `Lazy bridge upstream error: ${err.message}`, type: 'proxy_error' } }))
    } else {
      res.end()
    }
  })

  req.on('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy()
    }
  })

  if (bodyBuf && bodyBuf.length > 0) {
    upstreamReq.write(bodyBuf)
  }
  upstreamReq.end()
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > 20 * 1024 * 1024) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${LISTEN_HOST}:${LISTEN_PORT}`)

  if (req.method === 'GET' && urlObj.pathname === '/health') {
    if (urlObj.searchParams.get('wake') === '1') {
      try {
        await ensureBackendWarm()
      } catch (err) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, mode: 'lazy-proxy', backendState, error: err.message }))
        return
      }
    }
    const payload = {
      ok: true,
      plugin: 'dsh-diehao-bridge',
      mode: 'lazy-proxy',
      backendState,
      listenPort: LISTEN_PORT,
      backendPort: BACKEND_PORT,
      idleTimeoutSec: IDLE_TIMEOUT_SEC,
      idleSec: lastActivityAt ? Math.round((Date.now() - lastActivityAt) / 1000) : null,
      backendUptimeSec: backendState === 'warm' && backendStartedAt ? Math.round((Date.now() - backendStartedAt) / 1000) : 0,
      inFlight,
      nodeId: lastBackendHealth?.nodeId || 'local-win',
      nodeName: lastBackendHealth?.nodeName || '本机 DSH (按需唤醒)',
      lastWakeError,
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
    return
  }

  if (req.method === 'POST' && urlObj.pathname === '/sleep') {
    if (inFlight === 0 && child) {
      const proc = child
      child = null
      backendState = 'sleeping'
      lastBackendHealth = null
      killProcessTree(proc)
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, backendState, inFlight }))
    return
  }

  inFlight += 1
  lastActivityAt = Date.now()
  let decremented = false
  const done = () => {
    if (!decremented) {
      decremented = true
      inFlight = Math.max(0, inFlight - 1)
      lastActivityAt = Date.now()
    }
  }
  res.on('finish', done)
  res.on('close', done)

  try {
    const bodyBuf = ['GET', 'HEAD', 'OPTIONS'].includes((req.method || 'GET').toUpperCase())
      ? null
      : await readRequestBody(req)
    await ensureBackendWarm()
    proxyRequest(req, res, bodyBuf)
  } catch (err) {
    done()
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: `DSH 按需启动失败: ${err.message}`, type: 'lazy_wake_error' } }))
    }
  }
})

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(`listening on http://${LISTEN_HOST}:${LISTEN_PORT} (lazy backend=${BACKEND_PORT}, idle=${IDLE_TIMEOUT_SEC}s)`)
})

function shutdown() {
  log('shutting down lazy proxy and backend')
  if (child) {
    killProcessTree(child)
    child = null
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
