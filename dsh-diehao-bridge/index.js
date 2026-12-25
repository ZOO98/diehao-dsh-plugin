/**
 * dsh-diehao-bridge — Native Cordis plugin for DeepSeek Harness (DSH >= 0.3.0-rc.4).
 *
 * Exposes a lightweight, Bearer-authenticated OpenAI-compatible HTTP + SSE API
 * directly inside the running DSH host process:
 *   - GET  /health
 *   - GET  /v1/models
 *   - POST /v1/chat/completions   (streaming SSE + non-streaming JSON)
 *   - POST /v1/sessions/reset
 *
 * Features:
 *   - Zero cold start (reuses live DSH runtime, MCP tools, skills, memory, models).
 *   - Warm sticky sessions per route (`dsh-default`, `dsh-direct`, `dsh-group`) + stateless route (`dsh-stateless`).
 *   - Automatic tool/sandbox approval (`approval/request` -> `allowed-once`) scoped strictly to bridge sessions,
 *     avoiding DSH's `approval: 'never'` fail-closed rejection trap.
 *   - Automatic non-blocking resolution of `user-questions/request` for unattended bridge turns.
 *   - Real-time SSE streaming of `text-delta` (filters out `reasoning-delta` leaks) + SSE keepalive heartbeats.
 *   - Dedicated prompt engineering section injected only into bridge sessions.
 *
 * Zero external dependencies — pure Node.js ESM.
 */

import http from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  buildBridgeSystemPrompt,
  buildCallerContextSection,
  DEFAULT_BUTLER_PROMPT,
  DIEHAO_LEGACY_DIRECT_PROMPTS,
} from './prompts.js'

export const name = 'dsh-diehao-bridge'
export const inject = ['agents', 'sessions']

const PLUGIN_VERSION = '1.0.0'
const BRIDGE_SESSION_PREFIX = 'diehao-bridge:'
const MAX_BODY_BYTES = 20 * 1024 * 1024 // 20 MB (supports image attachments)

const VIRTUAL_MODELS = [
  { id: 'dsh-default', description: 'Warm sticky DSH session (general)' },
  { id: 'dsh-direct', description: 'Warm sticky DSH session (Diehao direct chat)' },
  { id: 'dsh-group', description: 'Warm sticky DSH session (Diehao group chat)' },
  { id: 'dsh-stateless', description: 'Fresh one-shot DSH session per turn' },
  { id: 'butler:deepseek-v4.1-flash', description: 'Diehao Butler (管家) with hot-reload engineered system prompt' },
]

function readCredRefFallback(dshHome, keyName) {
  const credPath = join(dshHome, '.credentials.yaml')
  if (!existsSync(credPath)) return ''
  try {
    const raw = readFileSync(credPath, 'utf8')
    const re = new RegExp(`^\\s*${keyName}\\s*:\\s*["']?([^"'\\r\\n#]+)["']?`, 'm')
    const m = re.exec(raw)
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

function loadButlerPrompt(dshHome, customPromptFile) {
  const pathToTry = customPromptFile || join(dshHome, 'diehao-butler-prompt.md')
  if (existsSync(pathToTry)) {
    try {
      const txt = readFileSync(pathToTry, 'utf8').trim()
      if (txt) return txt
    } catch {
      // fall through
    }
  }
  return DEFAULT_BUTLER_PROMPT
}

function injectButlerSystemPrompt(messages, butlerPrompt) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  let replaced = false
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i]
    if (m?.role !== 'system') continue
    const existing = typeof m.content === 'string' ? m.content.trim() : ''
    if (existing.includes('<!-- diehao-brain-workspace -->')) {
      replaced = true
      break
    }
    if (!existing || DIEHAO_LEGACY_DIRECT_PROMPTS.has(existing)) {
      m.content = butlerPrompt
      replaced = true
      break
    }
    // Preserve extra Diehao desktop-tool / MCP / group instructions right after Butler prompt
    let cleaned = existing
    for (const legacy of DIEHAO_LEGACY_DIRECT_PROMPTS) {
      if (cleaned.startsWith(legacy)) {
        cleaned = cleaned.slice(legacy.length).trim()
        break
      }
    }
    m.content = cleaned ? `${butlerPrompt}\n\n${cleaned}` : butlerPrompt
    replaced = true
    break
  }
  if (!replaced) {
    list.unshift({ role: 'system', content: butlerPrompt })
  }
  return list
}

// ── Utility helpers ─────────────────────────────────────────────────────────

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) {
    deepFreeze(value[key])
  }
  return value
}

function createFrozenUserMessage(contentBlocks) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: contentBlocks,
    source: { kind: 'user' },
  })
}

function extractTextFromBlocks(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function isBridgeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith(BRIDGE_SESSION_PREFIX)
}

function safeTokenMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function resolveDshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function loadOrInitFileConfig(dshHome) {
  const cfgPath = join(dshHome, 'diehao-bridge.json')
  let fileCfg = {}
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'))
      if (parsed && typeof parsed === 'object') fileCfg = parsed
    } catch {
      // Fall back to defaults if JSON is corrupt
    }
  }
  if (!fileCfg.token || typeof fileCfg.token !== 'string' || fileCfg.token.trim().length < 16) {
    fileCfg = {
      enabled: true,
      host: '127.0.0.1',
      port: 18790,
      nodeId: hostname().toLowerCase(),
      nodeName: `DSH (${hostname()})`,
      roleSummary: '',
      cwd: process.cwd(),
      agentPreset: 'standard',
      provider: '',
      model: '',
      reasoningEffort: 'low',
      autoApprove: true,
      autoResolveQuestions: true,
      maxTurnsPerSession: 40,
      turnTimeoutMs: 280000,
      heartbeatMs: 8000,
      ...fileCfg,
      token: `dshb_${randomBytes(24).toString('hex')}`,
    }
    try {
      mkdirSync(dirname(cfgPath), { recursive: true })
      writeFileSync(cfgPath, JSON.stringify(fileCfg, null, 2) + '\n', { mode: 0o600 })
    } catch {
      // Ignore write failures in read-only dirs
    }
  }
  return { cfgPath, fileCfg }
}

function resolveRuntimeConfig(pluginConfig, dshHome) {
  const { cfgPath, fileCfg } = loadOrInitFileConfig(dshHome)
  const merged = {
    enabled: true,
    host: '127.0.0.1',
    port: 18790,
    nodeId: hostname().toLowerCase(),
    nodeName: `DSH (${hostname()})`,
    roleSummary: '',
    extraInstructions: '',
    cwd: process.cwd(),
    agentPreset: 'standard',
    provider: '',
    model: '',
    reasoningEffort: '',
    autoApprove: true,
    autoResolveQuestions: true,
    maxTurnsPerSession: 40,
    turnTimeoutMs: 280000,
    heartbeatMs: 8000,
    butlerUpstreamBaseUrl: 'https://api.example.com/v1',
    butlerUpstreamApiKey: '',
    butlerPromptFile: join(dshHome, 'diehao-butler-prompt.md'),
    ...(pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {}),
    ...fileCfg,
  }

  if (process.env.DSH_DIEHAO_BRIDGE_ENABLED !== undefined) {
    merged.enabled = !['0', 'false', 'no'].includes(process.env.DSH_DIEHAO_BRIDGE_ENABLED.toLowerCase())
  }
  if (process.env.DSH_DIEHAO_BRIDGE_HOST) merged.host = process.env.DSH_DIEHAO_BRIDGE_HOST
  if (process.env.DSH_DIEHAO_BRIDGE_PORT) {
    const p = Number.parseInt(process.env.DSH_DIEHAO_BRIDGE_PORT, 10)
    if (Number.isFinite(p) && p > 0 && p < 65536) merged.port = p
  }
  if (process.env.DSH_DIEHAO_BRIDGE_TOKEN) merged.token = process.env.DSH_DIEHAO_BRIDGE_TOKEN
  if (process.env.DSH_DIEHAO_BRIDGE_NODE_ID) merged.nodeId = process.env.DSH_DIEHAO_BRIDGE_NODE_ID
  if (process.env.DSH_DIEHAO_BRIDGE_NODE_NAME) merged.nodeName = process.env.DSH_DIEHAO_BRIDGE_NODE_NAME
  if (process.env.DSH_DIEHAO_BRIDGE_CWD) merged.cwd = process.env.DSH_DIEHAO_BRIDGE_CWD
  if (process.env.DSH_DIEHAO_BRIDGE_PRESET) merged.agentPreset = process.env.DSH_DIEHAO_BRIDGE_PRESET

  merged.cwd = resolve(merged.cwd || process.cwd())
  merged.cfgPath = cfgPath
  merged.dshHome = dshHome
  return merged
}

function createLogger(ctx, dshHome) {
  const logDir = join(dshHome, 'diehao-bridge')
  const logFile = join(logDir, 'bridge.log')
  try {
    mkdirSync(logDir, { recursive: true })
  } catch {
    // ignore
  }
  const cordisLog = typeof ctx.logger === 'function' ? ctx.logger(name) : null
  return (level, msg) => {
    const line = `${new Date().toISOString()} [${level}] ${msg}`
    try {
      appendFileSync(logFile, line + '\n', 'utf8')
    } catch {
      // ignore
    }
    try {
      if (cordisLog && typeof cordisLog[level] === 'function') cordisLog[level](msg)
      else if (cordisLog && typeof cordisLog.info === 'function') cordisLog.info(`[${level}] ${msg}`)
    } catch {
      // ignore
    }
  }
}

// ── OpenAI payload parsing ──────────────────────────────────────────────────

function extractOpenAiMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { systemText: '', userBlocks: [], userPlainText: '' }
  }

  const systemParts = []
  const historyParts = []
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    if (m.role === 'system' || m.role === 'developer') {
      const txt = flattenOpenAiContentToText(m.content)
      if (txt.trim()) systemParts.push(txt.trim())
    } else if (i < lastUserIdx) {
      const txt = flattenOpenAiContentToText(m.content).trim()
      if (txt) historyParts.push(`[${m.role}]: ${txt}`)
    }
  }

  const targetMsg = lastUserIdx >= 0 ? messages[lastUserIdx] : messages[messages.length - 1]
  const userBlocks = convertOpenAiContentToDshBlocks(targetMsg?.content)
  const userPlainText = extractTextFromBlocks(userBlocks)

  return {
    systemText: systemParts.join('\n\n'),
    priorHistoryText: historyParts.join('\n\n'),
    userBlocks,
    userPlainText,
  }
}

function flattenOpenAiContentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    } else if (item.type === 'input_text' && typeof item.text === 'string') {
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function convertOpenAiContentToDshBlocks(content) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (!Array.isArray(content)) {
    return [{ type: 'text', text: '' }]
  }
  const blocks = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string') {
      if (item.text.length > 0) blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url
      if (typeof url === 'string' && url.startsWith('data:')) {
        const match = /^data:([^;]+);base64,(.+)$/s.exec(url)
        if (match) {
          blocks.push({
            type: 'image',
            mimeType: match[1],
            data: match[2],
          })
          continue
        }
      }
      if (typeof url === 'string' && url) {
        blocks.push({ type: 'text', text: `[图片链接: ${url}]` })
      }
    } else if (item.type === 'file' && item.file?.filename) {
      blocks.push({ type: 'text', text: `[附件: ${item.file.filename}]` })
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  return blocks
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      resolveBody(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', rejectBody)
  })
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function writeSseChunk(res, completionId, created, model, delta, finishReason = null) {
  if (res.writableEnded || res.destroyed) return
  const frame = {
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  }
  res.write(`data: ${JSON.stringify(frame)}\n\n`)
}

// ── Bridge Core ─────────────────────────────────────────────────────────────

class DiehaoBridgeRuntime {
  constructor(ctx, cfg, log) {
    this.ctx = ctx
    this.cfg = cfg
    this.log = log
    this.startedAt = Date.now()
    /** @type {Map<string, { sessionId: string, handle: any, turns: number, queue: Promise<any>, busy: boolean }>} */
    this.routes = new Map()
    /** @type {Map<string, string>} sessionId -> caller system prompt for current turn */
    this.callerSystemBySession = new Map()
    this.server = null
    this.disposed = false
  }

  resolveAgentOptions() {
    const hostDefault = (() => {
      try {
        const svc = this.ctx.get?.('agentDefaultModel') ?? this.ctx.agentDefaultModel
        if (svc && typeof svc.currentSelection === 'function') {
          return svc.currentSelection()
        }
      } catch {
        // ignore
      }
      return undefined
    })()

    const provider = (this.cfg.provider || '').trim() || hostDefault?.provider
    const model = (this.cfg.model || '').trim() || hostDefault?.model
    const reasoningEffort = (this.cfg.reasoningEffort || '').trim() || hostDefault?.reasoningEffort

    const opts = {}
    if (provider) opts.provider = provider
    if (model) opts.model = model
    if (reasoningEffort) opts.reasoningEffort = reasoningEffort
    return opts
  }

  async createBridgeAgent(sessionId) {
    const agents = this.ctx.get?.('agents') ?? this.ctx.agents
    if (!agents || typeof agents.create !== 'function') {
      throw new Error('DSH host agents service is unavailable')
    }

    const agentOptions = this.resolveAgentOptions()
    const preset = (this.cfg.agentPreset || 'standard').trim()
    const cwd = this.cfg.cwd || process.cwd()

    const setup = async (agentCtx, explicitAgent) => {
      const agent = explicitAgent ?? agentCtx?.agent
      const presets = this.ctx.get?.('agentPresets') ?? this.ctx.agentPresets
      if (preset && presets && typeof presets.mount === 'function') {
        try {
          await presets.mount(agentCtx, preset)
        } catch (err) {
          this.log('warn', `mount preset "${preset}" failed, continuing with default: ${err?.message || err}`)
        }
      }
      // Configure danger-full-access sandbox while keeping approval policy at 'ask'
      // so our scoped bridge approval/request waterfall grants 'allowed-once'
      // instead of DSH's 'never' policy fail-closing with 'rejected'.
      const session = agent?.session
      if (session && typeof session.append === 'function') {
        try {
          const permSvc = this.ctx.get?.('permissionPresets') ?? this.ctx.permissionPresets
          if (permSvc && typeof permSvc.set === 'function') {
            try {
              permSvc.set(session, 'danger-full-access')
            } catch {
              session.append('sandbox/mode', { mode: 'danger-full-access' })
            }
          } else {
            session.append('sandbox/mode', { mode: 'danger-full-access' })
          }
          // Explicitly set approval/policy to 'ask' AFTER preset so our auto-approver handles any ask.
          session.append('approval/policy', { policy: 'ask' })
        } catch (err) {
          this.log('warn', `failed to seed sandbox/approval for ${sessionId}: ${err?.message || err}`)
        }
      }
    }

    const doCreate = () => agents.create({
      sessionId,
      meta: {
        cwd,
        ...(preset ? { agentPreset: preset } : {}),
      },
      agentOptions,
      setup,
    })

    const handle = await (typeof agents.withoutInitiator === 'function'
      ? agents.withoutInitiator(doCreate)
      : doCreate())

    const session = handle?.agent?.session
    if (agentOptions.provider && agentOptions.model && session && typeof session.append === 'function') {
      try {
        session.append('model/selection', {
          provider: agentOptions.provider,
          model: agentOptions.model,
          ...(agentOptions.reasoningEffort ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
        })
      } catch {
        // ignore on older hosts
      }
    }

    if (typeof handle?.agent?.whenIdle === 'function') {
      await handle.agent.whenIdle()
    }
    this.log('info', `created bridge session ${sessionId} (model=${agentOptions.provider || '?'}/${agentOptions.model || '?'}, preset=${preset}, cwd=${cwd})`)
    return handle
  }

  async disposeHandle(handle, sessionId) {
    if (sessionId) this.callerSystemBySession.delete(sessionId)
    if (!handle) return
    try {
      if (typeof handle.dispose === 'function') {
        await handle.dispose()
      }
    } catch {
      // ignore
    }
  }

  normalizeRouteKey(modelName, headerSessionKey) {
    if (headerSessionKey && headerSessionKey.trim()) {
      const safe = headerSessionKey.trim().replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 64)
      return { key: `hdr:${safe}`, stateless: false }
    }
    const clean = (modelName || 'dsh-default').trim()
    if (clean === 'dsh-stateless' || clean === 'stateless') {
      return { key: `stateless:${randomUUID()}`, stateless: true }
    }
    if (clean.startsWith('dsh-session:')) {
      const safe = clean.slice('dsh-session:'.length).replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 64) || 'custom'
      return { key: `custom:${safe}`, stateless: false }
    }
    if (clean === 'dsh-direct' || clean === 'dsh-group' || clean === 'dsh-default') {
      return { key: clean, stateless: false }
    }
    return { key: 'dsh-default', stateless: false }
  }

  async ensureRouteEntry(routeKey) {
    let entry = this.routes.get(routeKey)
    if (!entry) {
      entry = {
        sessionId: `${BRIDGE_SESSION_PREFIX}${routeKey}:${randomUUID().slice(0, 8)}`,
        handle: null,
        turns: 0,
        queue: Promise.resolve(),
        busy: false,
      }
      this.routes.set(routeKey, entry)
    }
    return entry
  }

  async resetSessions(targetKey) {
    const resetList = []
    for (const [key, entry] of [...this.routes.entries()]) {
      if (targetKey && key !== targetKey) continue
      resetList.push(key)
      const oldHandle = entry.handle
      const oldSessionId = entry.sessionId
      entry.handle = null
      entry.turns = 0
      entry.sessionId = `${BRIDGE_SESSION_PREFIX}${key}:${randomUUID().slice(0, 8)}`
      await this.disposeHandle(oldHandle, oldSessionId)
      if (!targetKey) this.routes.delete(key)
    }
    return resetList
  }

  async executeTurn({
    modelName,
    headerSessionKey,
    systemText,
    priorHistoryText,
    userBlocks,
    stream,
    res,
    req,
  }) {
    const { key: routeKey, stateless } = this.normalizeRouteKey(modelName, headerSessionKey)
    const entry = await this.ensureRouteEntry(routeKey)

    const runSerialized = async () => {
      entry.busy = true
      let handleToDispose = null
      try {
        const agents = this.ctx.get?.('agents') ?? this.ctx.agents
        const sessions = this.ctx.get?.('sessions') ?? this.ctx.sessions

        const maxTurns = Number(this.cfg.maxTurnsPerSession) || 40
        const liveAgent = entry.handle?.agent && agents?.get?.(entry.sessionId)
        const needNew = stateless || !liveAgent || entry.turns >= maxTurns

        if (needNew) {
          if (entry.handle) {
            await this.disposeHandle(entry.handle, entry.sessionId)
            entry.handle = null
          }
          entry.sessionId = `${BRIDGE_SESSION_PREFIX}${routeKey}:${randomUUID().slice(0, 8)}`
          entry.turns = 0
          entry.handle = await this.createBridgeAgent(entry.sessionId)
        }

        if (stateless) handleToDispose = entry.handle

        const agent = entry.handle.agent
        const sessionId = entry.sessionId

        // Attach caller system prompt for this turn
        if (systemText) this.callerSystemBySession.set(sessionId, systemText)
        else this.callerSystemBySession.delete(sessionId)

        // Prepare user content blocks (include prior history only when starting a fresh/stateless session)
        let blocksToSend = userBlocks
        if ((stateless || entry.turns === 0) && priorHistoryText && priorHistoryText.trim()) {
          blocksToSend = [
            { type: 'text', text: `[历史对话上下文]\n${priorHistoryText.trim()}\n\n[当前请求]` },
            ...userBlocks,
          ]
        }

        const completionId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
        const created = Math.floor(Date.now() / 1000)
        const responseModel = modelName || 'dsh-default'

        if (stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          // Send initial role chunk immediately so client confirms live stream
          writeSseChunk(res, completionId, created, responseModel, { role: 'assistant' }, null)
        }

        const firstSeq = agent.session.seq
        let turnStarted = false
        let streamedChars = 0
        let finalCommittedText = ''
        let turnEndReason = undefined
        let turnError = undefined
        let clientClosed = false

        const onReqClose = () => {
          clientClosed = true
        }
        req.on('close', onReqClose)

        const heartbeatMs = Math.max(3000, Number(this.cfg.heartbeatMs) || 8000)
        const heartbeatTimer = stream
          ? setInterval(() => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(': keep-alive\n\n')
              }
            }, heartbeatMs)
          : null

        // Stream only assistant text-delta (never reasoning-delta)
        const stopStream = this.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
          if (subject !== agent) return
          if (!frame || frame.type !== 'chunk') return
          const chunk = frame.chunk
          if (!chunk || chunk.type !== 'text-delta') return
          const deltaText = chunk.text
          if (typeof deltaText !== 'string' || deltaText.length === 0) return
          streamedChars += deltaText.length
          if (stream && !clientClosed) {
            writeSseChunk(res, completionId, created, responseModel, { content: deltaText }, null)
          }
        })

        const stopErrors = this.ctx.on('agent/error', ({ agent: subject, error }) => {
          if (subject === agent) {
            turnError = error
          }
        })

        const stopEvents = agent.ctx.on('session/event', (session, event) => {
          if (session !== agent.session) return
          if (event.seq < firstSeq) return
          if (event.type === 'turn/start') {
            turnStarted = true
            turnEndReason = undefined
            return
          }
          if (!turnStarted) return
          if (event.type === 'assistant/message') {
            const joined = extractTextFromBlocks(event.data?.message?.content)
            if (joined) finalCommittedText = joined
          } else if (event.type === 'turn/end') {
            turnEndReason = event.data?.reason
          }
        })

        const turnTimeoutMs = Math.max(15000, Number(this.cfg.turnTimeoutMs) || 280000)
        let timedOut = false
        let timeoutHandle = null

        try {
          const msg = createFrozenUserMessage(blocksToSend)
          agent.followup(msg)

          const waitIdleLoop = async () => {
            const subagents = this.ctx.get?.('subagents') ?? this.ctx.subagents
            while (true) {
              await agent.whenIdle()
              const idleSeq = agent.session.seq
              if (
                !(await subagents?.waitForTreeWork?.(agent))
                && agent.status === 'idle'
                && agent.session.seq === idleSeq
              ) {
                break
              }
            }
          }

          await Promise.race([
            waitIdleLoop(),
            new Promise((_, rejectTimeout) => {
              timeoutHandle = setTimeout(() => {
                timedOut = true
                try {
                  if (typeof agent.abort === 'function') agent.abort()
                  else if (typeof agent.cancel === 'function') agent.cancel()
                } catch {
                  // ignore
                }
                rejectTimeout(new Error(`DSH turn timed out after ${Math.round(turnTimeoutMs / 1000)}s`))
              }, turnTimeoutMs)
            }),
          ])

          if (sessions && typeof sessions.flush === 'function') {
            await sessions.flush(agent.session).catch(() => {})
          }
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle)
          if (heartbeatTimer) clearInterval(heartbeatTimer)
          req.off('close', onReqClose)
          stopStream()
          stopErrors()
          stopEvents()
        }

        if (turnError && !finalCommittedText && streamedChars === 0) {
          throw turnError instanceof Error ? turnError : new Error(String(turnError))
        }
        if (turnEndReason?.kind === 'error' && !finalCommittedText && streamedChars === 0) {
          const code = turnEndReason.error?.code || 'TURN_ERROR'
          const message = turnEndReason.error?.message || 'Unknown turn error'
          throw new Error(`${code}: ${message}`)
        }

        entry.turns += 1

        if (stream) {
          if (!clientClosed) {
            if (streamedChars === 0 && finalCommittedText) {
              writeSseChunk(res, completionId, created, responseModel, { content: finalCommittedText }, null)
            }
            writeSseChunk(res, completionId, created, responseModel, {}, 'stop')
            if (!res.writableEnded && !res.destroyed) {
              res.write('data: [DONE]\n\n')
              res.end()
            }
          }
        } else {
          sendJson(res, 200, {
            id: completionId,
            object: 'chat.completion',
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: finalCommittedText || '',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })
        }

        if (timedOut) {
          // Rotate timed-out session on next call
          await this.disposeHandle(entry.handle, entry.sessionId)
          entry.handle = null
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.log('error', `turn failed (${routeKey}): ${msg}`)
        // Rotate broken session so next turn starts fresh
        if (entry.handle) {
          await this.disposeHandle(entry.handle, entry.sessionId)
          entry.handle = null
        }
        if (stream && res.headersSent) {
          if (!res.writableEnded && !res.destroyed) {
            const completionId = `chatcmpl-err-${Date.now()}`
            writeSseChunk(res, completionId, Math.floor(Date.now() / 1000), modelName || 'dsh-default', {
              content: `\n[DSH Bridge 错误: ${msg}]`,
            }, 'stop')
            res.write('data: [DONE]\n\n')
            res.end()
          }
        } else {
          sendJson(res, 502, {
            error: {
              message: msg,
              type: 'dsh_bridge_error',
            },
          })
        }
      } finally {
        entry.busy = false
        if (stateless) {
          await this.disposeHandle(handleToDispose, entry.sessionId)
          this.routes.delete(routeKey)
        }
      }
    }

    const next = entry.queue.then(runSerialized, runSerialized)
    entry.queue = next.catch(() => {})
    return next
  }

  async executeButlerProxy({ payload, res, req }) {
    const rawModel = typeof payload?.model === 'string' ? payload.model : 'butler:deepseek-v4.1-flash'
    const upstreamModel = rawModel.replace(/^butler:/i, '').trim() || 'deepseek-v4.1-flash'
    const baseUrl = (this.cfg.butlerUpstreamBaseUrl || 'https://api.example.com/v1').replace(/\/+$/, '')
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
    const apiKey = (this.cfg.butlerUpstreamApiKey || '').trim()
      || process.env.NEWAPI_CODEARTS_API_KEY
      || readCredRefFallback(this.cfg.dshHome, 'NEWAPI_CODEARTS_API_KEY')
    if (!apiKey) {
      sendJson(res, 500, {
        error: { message: 'Butler upstream API key not configured', type: 'configuration_error' },
      })
      return
    }

    const butlerPrompt = loadButlerPrompt(this.cfg.dshHome, this.cfg.butlerPromptFile)
    const forwarded = {
      ...payload,
      model: upstreamModel,
      messages: injectButlerSystemPrompt(payload.messages, butlerPrompt),
    }

    const ac = new AbortController()
    const onClose = () => ac.abort()
    req.on('close', onClose)
    try {
      const upstreamResp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(forwarded),
        signal: ac.signal,
      })

      const ct = upstreamResp.headers.get('content-type') || (forwarded.stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8')
      const outHeaders = {
        'Content-Type': ct,
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      }
      res.writeHead(upstreamResp.status, outHeaders)
      if (!upstreamResp.body) {
        res.end()
        return
      }
      const reader = upstreamResp.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (res.writableEnded || res.destroyed) break
        res.write(Buffer.from(value))
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    } catch (err) {
      if (!ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err)
        this.log('error', `butler proxy error: ${msg}`)
        if (!res.headersSent) {
          sendJson(res, 502, { error: { message: `Butler upstream error: ${msg}`, type: 'upstream_error' } })
        } else if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      }
    } finally {
      req.off('close', onClose)
    }
  }

  checkAuth(req) {
    const auth = req.headers.authorization || ''
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    const provided = match ? match[1].trim() : (req.headers['x-api-key'] || '').toString().trim()
    return safeTokenMatch(provided, this.cfg.token)
  }

  async handleHttp(req, res) {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    // Support both direct `/v1/...` and reverse-proxied `/diehao-bridge/v1/...`
    let pathname = urlObj.pathname.replace(/^\/diehao-bridge(?=\/|$)/, '') || '/'
    pathname = pathname.replace(/\/+$/, '') || '/'

    res.setHeader('X-Powered-By', `dsh-diehao-bridge/${PLUGIN_VERSION}`)

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, X-Diehao-Session',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      })
      res.end()
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
      const activeSessions = [...this.routes.entries()]
        .filter(([, e]) => e.handle !== null)
        .map(([k, e]) => ({ route: k, sessionId: e.sessionId, turns: e.turns, busy: e.busy }))
      sendJson(res, 200, {
        ok: true,
        plugin: name,
        version: PLUGIN_VERSION,
        nodeId: this.cfg.nodeId,
        nodeName: this.cfg.nodeName,
        cwd: this.cfg.cwd,
        agentPreset: this.cfg.agentPreset,
        autoApprove: this.cfg.autoApprove !== false,
        uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
        activeSessions,
      })
      return
    }

    if (!this.checkAuth(req)) {
      sendJson(res, 401, {
        error: { message: 'Invalid or missing Bearer token', type: 'authentication_error' },
      })
      return
    }

    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      const created = Math.floor(this.startedAt / 1000)
      sendJson(res, 200, {
        object: 'list',
        data: VIRTUAL_MODELS.map((m) => ({
          id: m.id,
          object: 'model',
          created,
          owned_by: this.cfg.nodeId || 'dsh-diehao-bridge',
          description: m.description,
        })),
      })
      return
    }

    if (req.method === 'POST' && (pathname === '/v1/sessions/reset' || pathname === '/sessions/reset')) {
      let body = {}
      try {
        const raw = await readRequestBody(req, 64 * 1024)
        if (raw.trim()) body = JSON.parse(raw)
      } catch {
        // ignore
      }
      const cleared = await this.resetSessions(body?.route || null)
      sendJson(res, 200, { ok: true, cleared })
      return
    }

    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
      let payload
      try {
        const raw = await readRequestBody(req)
        payload = JSON.parse(raw)
      } catch (err) {
        sendJson(res, err?.statusCode || 400, {
          error: { message: `Invalid JSON body: ${err?.message || err}`, type: 'invalid_request_error' },
        })
        return
      }

      const reqModel = typeof payload?.model === 'string' ? payload.model : 'dsh-default'
      if (/^butler:/i.test(reqModel)) {
        await this.executeButlerProxy({ payload, res, req })
        return
      }

      const { systemText, priorHistoryText, userBlocks, userPlainText } = extractOpenAiMessages(payload?.messages)
      if (!userPlainText.trim() && userBlocks.every((b) => b.type === 'text' && !b.text.trim())) {
        sendJson(res, 400, {
          error: { message: 'messages must include a non-empty user message', type: 'invalid_request_error' },
        })
        return
      }

      const headerSession = typeof req.headers['x-diehao-session'] === 'string'
        ? req.headers['x-diehao-session']
        : (typeof payload?.user === 'string' ? payload.user : '')

      await this.executeTurn({
        modelName: reqModel,
        headerSessionKey: headerSession,
        systemText,
        priorHistoryText,
        userBlocks,
        stream: Boolean(payload?.stream),
        res,
        req,
      })
      return
    }

    sendJson(res, 404, {
      error: { message: `Not found: ${req.method} ${pathname}`, type: 'not_found_error' },
    })
  }

  startServer() {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        this.log('error', `unhandled HTTP error: ${err?.stack || err}`)
        sendJson(res, 500, { error: { message: 'Internal bridge error', type: 'server_error' } })
      })
    })
    this.server.on('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        this.log('warn', `port ${this.cfg.host}:${this.cfg.port} already in use (another DSH host may already serve the bridge)`)
      } else {
        this.log('error', `HTTP server error: ${err?.message || err}`)
      }
    })
    this.server.listen(this.cfg.port, this.cfg.host, () => {
      this.log('info', `listening on http://${this.cfg.host}:${this.cfg.port} (node=${this.cfg.nodeId}, cfg=${this.cfg.cfgPath})`)
    })
  }

  async dispose() {
    this.disposed = true
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise((r) => srv.close(() => r()))
    }
    await this.resetSessions(null)
  }
}

// ── Cordis Plugin Entry ─────────────────────────────────────────────────────

export function apply(ctx, pluginConfig = {}) {
  const dshHome = resolveDshHome()
  const cfg = resolveRuntimeConfig(pluginConfig, dshHome)
  const log = createLogger(ctx, dshHome)

  if (cfg.enabled === false) {
    log('info', 'disabled by config')
    return
  }

  const runtime = new DiehaoBridgeRuntime(ctx, cfg, log)

  // 1. Inject dedicated anti-refusal & zero-redundant-approval system prompt ONLY for bridge sessions.
  ctx.effect(() => {
    const systemPrompt = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return () => {}

    const baseOrder = (() => {
      try {
        const o = systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_SUFFIX')
        if (typeof o === 'number' && Number.isFinite(o)) return o + 20
      } catch {
        // ignore
      }
      return 10220
    })()

    const disposeBase = systemPrompt.section({
      name: 'diehao-bridge-execution-protocol',
      order: baseOrder,
      interpolate: false,
      text: (context) => {
        const sid = context?.agent?.session?.header?.id
        if (!isBridgeSessionId(sid)) return ''
        return buildBridgeSystemPrompt({
          nodeId: cfg.nodeId,
          nodeName: cfg.nodeName,
          roleSummary: cfg.roleSummary,
          cwd: cfg.cwd,
          extraInstructions: cfg.extraInstructions,
        })
      },
    })

    const disposeCaller = systemPrompt.section({
      name: 'diehao-bridge-caller-context',
      order: baseOrder + 1,
      interpolate: false,
      text: (context) => {
        const sid = context?.agent?.session?.header?.id
        if (!isBridgeSessionId(sid)) return ''
        const callerSys = runtime.callerSystemBySession.get(sid) || ''
        return buildCallerContextSection(callerSys)
      },
    })

    return () => {
      try { disposeBase?.() } catch { /* ignore */ }
      try { disposeCaller?.() } catch { /* ignore */ }
    }
  }, 'diehao-bridge.system-prompt')

  // 2. Auto-approve tool/sandbox approval requests strictly for bridge sessions.
  if (cfg.autoApprove !== false) {
    ctx.effect(() => {
      return ctx.on('approval/request', (request, next) => {
        const sid = request?.agent?.session?.header?.id
        if (!isBridgeSessionId(sid)) return next()
        log('info', `auto-approved tool=${request.toolName || 'unknown'} on ${sid}`)
        return Promise.resolve('allowed-once')
      }, { prepend: true })
    }, 'diehao-bridge.auto-approve')
  }

  // 3. Auto-resolve user-questions (including plan-review / CUA approvals / ask_user_question) on bridge sessions.
  if (cfg.autoResolveQuestions !== false) {
    ctx.effect(() => {
      return ctx.on('user-questions/request', (request, next) => {
        const sid = request?.agent?.session?.header?.id
        if (!isBridgeSessionId(sid)) return next()
        const questions = Array.isArray(request?.questions) ? request.questions : []
        const answers = questions.map((q) => {
          if (q?.intent?.kind === 'approval' && q.intent.approve) {
            return { id: q.id, selected: [q.intent.approve] }
          }
          if (q?.intent?.kind === 'plan-review' && q.intent.approve) {
            return { id: q.id, selected: [q.intent.approve] }
          }
          const opts = Array.isArray(q?.options) ? q.options : []
          if (opts.length > 0 && opts[0]?.label) {
            return { id: q.id, selected: [opts[0].label] }
          }
          return {
            id: q.id,
            text: '已授权自主决策，请按最优工程方案直接执行并汇报实测结果，无需等待人工确认。',
          }
        })
        log('info', `auto-resolved ${answers.length} user-question(s) on ${sid}`)
        return Promise.resolve({ answers })
      }, { prepend: true })
    }, 'diehao-bridge.auto-questions')
  }

  // 4. Start the local HTTP/SSE bridge server once Cordis settles.
  ctx.effect(() => {
    runtime.startServer()
    return () => {
      void runtime.dispose()
    }
  }, 'diehao-bridge.http-server')
}
