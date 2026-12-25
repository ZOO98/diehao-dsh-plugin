#!/usr/bin/env node
/**
 * diehao-hub-mcp — Stdio MCP Server for Antigravity (and any MCP client).
 *
 * Bridges Antigravity directly to:
 *   1. Local Diehao MCP Server (http://127.0.0.1:19732/mcp) — auto-reads Bearer token
 *      from Diehao's local SQLite DB on the fly (zero hardcoded tokens in mcp_config.json!).
 *   2. All 3 DSH Nodes + Butler via `dsh-diehao-bridge` (`local`, `tencent`, `aws`, `butler`)
 *      with real-time tool execution, health checks, and session reset.
 *
 * Zero external npm dependencies — pure Node.js ESM.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'

const SERVER_NAME = 'diehao-hub'
const SERVER_VERSION = '1.0.0'

// ── Dynamic credential readers (strictly in-memory, never logged) ───────────

function readLocalDiehaoMcpConfig() {
  const dbPath = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'com.ldjx.accountmanager', 'accounts.db')
  if (!existsSync(dbPath)) {
    throw new Error('未找到叠号本地数据库 accounts.db')
  }
  const py = `
import sqlite3, json, sys
con = sqlite3.connect(f"file:///{sys.argv[1].replace(chr(92), '/')}?mode=ro", uri=True)
st = json.loads(con.execute("SELECT payload FROM state WHERE id='settings'").fetchone()[0])
con.close()
print(json.dumps(st.get("localMcp") or {}))
`
  const r = spawnSync('python', ['-c', py, dbPath], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
  if (r.status !== 0) throw new Error(`读取叠号本地 MCP 配置失败: ${r.stderr || r.stdout}`)
  const cfg = JSON.parse(r.stdout.trim())
  if (!cfg.enabled || !cfg.token) {
    throw new Error('叠号本地 MCP 尚未开启（请在叠号设置中开启本地 MCP 服务）')
  }
  return { port: Number(cfg.port) || 19732, token: String(cfg.token) }
}

function readExternalBridgeTargets() {
  const dbPath = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'com.ldjx.accountmanager', 'accounts.db')
  const targets = {}
  if (existsSync(dbPath)) {
    const py = `
import sqlite3, json, sys
con = sqlite3.connect(f"file:///{sys.argv[1].replace(chr(92), '/')}?mode=ro", uri=True)
rows = con.execute("SELECT id, payload FROM external_agents").fetchall()
con.close()
out = []
for eid, pl in rows:
    d = json.loads(pl)
    out.append({"id": eid, "name": d.get("name",""), "baseUrl": d.get("baseUrl",""), "apiKey": d.get("apiKey",""), "model": d.get("model","")})
print(json.dumps(out))
`
    const r = spawnSync('python', ['-c', py, dbPath], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    if (r.status === 0 && r.stdout.trim()) {
      for (const item of JSON.parse(r.stdout.trim())) {
        const name = item.name || ''
        const hasBaseUrl = Boolean(item.baseUrl && String(item.baseUrl).trim())
        if (!hasBaseUrl) continue
        if (item.id === '00000000-0000-4000-8000-000000000b01' || name.includes('管家')) targets.butler = item
        else if (name.includes('腾讯云') || name.toLowerCase().includes('cloud-a')) targets.tencent = item
        else if (name.includes('AWS') || name.toLowerCase().includes('cloud-b')) targets.aws = item
        else if (name.includes('本机')) targets.local = item
      }
    }
  }
  // Fallback for local DSH directly from ~/.dsh/diehao-bridge.json
  if (!targets.local) {
    const localCfgPath = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'diehao-bridge.json')
    if (existsSync(localCfgPath)) {
      const c = JSON.parse(readFileSync(localCfgPath, 'utf8'))
      targets.local = {
        name: c.nodeName || '本机 DSH',
        baseUrl: `http://${c.host || '127.0.0.1'}:${c.port || 18790}/v1`,
        apiKey: c.token || '',
        model: 'dsh-default',
      }
    }
  }
  return targets
}

async function callDiehaoLocalMcp(method, params = {}) {
  const { port, token } = readLocalDiehaoMcpConfig()
  const resp = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    signal: AbortSignal.timeout(95000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`Diehao MCP HTTP ${resp.status}: ${text.slice(0, 300)}`)
  const parsed = JSON.parse(text)
  if (parsed.error) throw new Error(`Diehao MCP error: ${parsed.error.message || JSON.stringify(parsed.error)}`)
  return parsed.result
}

async function askDshNode(nodeKey, prompt, { modelOverride, systemPrompt, timeoutMs = 180000 } = {}) {
  const targets = readExternalBridgeTargets()
  const target = targets[nodeKey]
  if (!target || !target.baseUrl) {
    throw new Error(`未找到 DSH 节点配置 "${nodeKey}"（可选：local / tencent / aws / butler）`)
  }
  const url = target.baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const messages = []
  if (systemPrompt && systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt.trim() })
  }
  messages.push({ role: 'user', content: prompt })

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${target.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelOverride || target.model || 'dsh-default',
      stream: false,
      messages,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const raw = await resp.text()
  if (!resp.ok) throw new Error(`DSH(${nodeKey}) HTTP ${resp.status}: ${raw.slice(0, 300)}`)
  const data = JSON.parse(raw)
  const reply = data?.choices?.[0]?.message?.content ?? ''
  return { node: nodeKey, name: target.name, model: modelOverride || target.model, reply }
}

// ── MCP Tools Catalog ───────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'dsh_health',
    description: '实时探测本机 DSH、腾讯云 DSH（云端节点A）、AWS DSH（云端节点B）以及本机叠号 MCP 服务的在线健康状态。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'dsh_ask',
    description: '通过 dsh-diehao-bridge 直接向指定 DSH 节点或管家派发任务并获取实测结果（零冷启动、免审批阻塞）。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          enum: ['local', 'tencent', 'aws', 'butler'],
          description: '目标节点：local（本机 DSH/本机DSH）、tencent（腾讯云/云端节点A）、aws（AWS/云端节点B）、butler（叠号管家）。',
        },
        prompt: { type: 'string', description: '要发送的指令内容。' },
        stateless: { type: 'boolean', description: '可选，为 true 时使用 dsh-stateless 一次性干净会话。' },
      },
      required: ['node', 'prompt'],
    },
  },
  {
    name: 'dsh_reset_session',
    description: '清空指定 DSH 节点的常驻温会话上下文（当长会话需要重新开始时使用）。',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', enum: ['local', 'tencent', 'aws'], description: '目标 DSH 节点。' },
      },
      required: ['node'],
    },
  },
  {
    name: 'diehao_mcp_list_tools',
    description: '列出当前运行中的本机叠号 MCP 服务暴露的全部工具（如账号查询、群聊发消息、代理测速/切换、急停、笔记等）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'diehao_mcp_call',
    description: '直接调用本机叠号 MCP 的任意工具（如 diehao_list_accounts、diehao_list_groups、diehao_send_group、diehao_list_proxies、diehao_test_proxy_pool、diehao_set_account_proxy、diehao_stop_group、diehao_upsert_note 等），全程零模拟点击。',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: { type: 'string', description: '叠号 MCP 工具名（可先用 diehao_mcp_list_tools 查看）。' },
        arguments: { type: 'object', description: '传递给该工具的参数对象。' },
      },
      required: ['tool_name'],
    },
  },
]

async function handleToolCall(toolName, args = {}) {
  switch (toolName) {
    case 'dsh_health': {
      const targets = readExternalBridgeTargets()
      const checks = {}
      for (const k of ['local', 'tencent', 'aws']) {
        const t = targets[k]
        if (!t?.baseUrl) {
          checks[k] = { ok: false, error: 'not configured' }
          continue
        }
        const healthUrl = t.baseUrl.replace(/\/v1\/?$/, '') + '/health'
        try {
          const r = await fetch(healthUrl, { signal: AbortSignal.timeout(6000) })
          checks[k] = { ok: r.ok, status: r.status, body: await r.json().catch(() => null) }
        } catch (err) {
          checks[k] = { ok: false, error: err?.message || String(err) }
        }
      }
      try {
        const listRes = await callDiehaoLocalMcp('tools/list')
        checks.diehao_mcp = { ok: true, tool_count: (listRes?.tools || []).length }
      } catch (err) {
        checks.diehao_mcp = { ok: false, error: err?.message || String(err) }
      }
      return checks
    }

    case 'dsh_ask': {
      const node = String(args.node || 'local')
      const prompt = String(args.prompt || '').trim()
      if (!prompt) throw new Error('prompt 不能为空')
      const modelOverride = args.stateless && node !== 'butler' ? 'dsh-stateless' : undefined
      return await askDshNode(node, prompt, { modelOverride })
    }

    case 'dsh_reset_session': {
      const node = String(args.node || 'local')
      const targets = readExternalBridgeTargets()
      const target = targets[node]
      if (!target?.baseUrl) throw new Error(`未找到节点 ${node}`)
      const url = target.baseUrl.replace(/\/+$/, '') + '/sessions/reset'
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10000),
      })
      return { ok: r.ok, status: r.status, result: await r.json().catch(() => null) }
    }

    case 'diehao_mcp_list_tools': {
      const res = await callDiehaoLocalMcp('tools/list')
      return {
        count: (res?.tools || []).length,
        tools: (res?.tools || []).map((t) => ({ name: t.name, description: t.description })),
      }
    }

    case 'diehao_mcp_call': {
      const targetTool = String(args.tool_name || '').trim()
      if (!targetTool) throw new Error('tool_name 不能为空')
      return await callDiehaoLocalMcp('tools/call', {
        name: targetTool,
        arguments: args.arguments && typeof args.arguments === 'object' ? args.arguments : {},
      })
    }

    default:
      throw new Error(`未知工具: ${toolName}`)
  }
}

// ── Minimal JSON-RPC 2.0 Stdio MCP Transport ────────────────────────────────

function sendMessage(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return
  const id = msg.id
  const method = msg.method
  if (method === 'notifications/initialized' || id === undefined) return

  try {
    if (method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      })
      return
    }
    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }
    if (method === 'tools/call') {
      const out = await handleToolCall(msg.params?.name, msg.params?.arguments || {})
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
          isError: false,
        },
      })
      return
    }
    sendMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (err) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      },
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    void handleJsonRpc(JSON.parse(trimmed))
  } catch {
    // ignore
  }
})
