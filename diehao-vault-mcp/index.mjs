#!/usr/bin/env node
/**
 * diehao-vault-mcp — Zero-Plaintext Secret Vault & Execution Broker (stdio MCP).
 *
 * Solves Muse's strict no-secret-storage policy and eliminates manual key copy-pasting:
 *   - Stores credentials encrypted at rest (AES-256-GCM) with local master key (0600).
 *   - Exposes ONLY `sec:<alias>` handles and masked previews to agents.
 *   - Executes HTTP requests (`vault_http_request`) and local commands (`vault_run_command`)
 *     resolving `{{sec:<alias>}}` / `{{sec:<alias>.<field>}}` strictly in memory, and
 *     automatically scrubbing any secret values from stdout/stderr/HTTP responses.
 *   - Supports direct JSON capture from registration/API responses (`capture_as` + `capture_json_path`)
 *     and direct local file import (`vault_import_json_file`) so secrets never touch chat history.
 *   - Supports timed auto-clearing clipboard fill (`vault_fill_clipboard`) for web form signups.
 *
 * Zero external dependencies — pure Node.js ESM.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, statSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import readline from 'node:readline'

const SERVER_NAME = 'diehao-vault'
const SERVER_VERSION = '1.1.0'

function resolveVaultDir() {
  if (process.env.DIEHAO_VAULT_DIR && process.env.DIEHAO_VAULT_DIR.trim()) {
    return resolve(process.env.DIEHAO_VAULT_DIR.trim())
  }
  if (platform() === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'diehao-vault')
  }
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'diehao-vault')
}

const VAULT_DIR = resolveVaultDir()
const KEY_PATH = join(VAULT_DIR, '.master.key')
const STORE_PATH = join(VAULT_DIR, 'vault.enc.json')

function ensureVaultKey() {
  mkdirSync(VAULT_DIR, { recursive: true })
  if (existsSync(KEY_PATH)) {
    const hex = readFileSync(KEY_PATH, 'utf8').trim()
    const buf = Buffer.from(hex, 'hex')
    if (buf.length === 32) return buf
  }
  const key = randomBytes(32)
  writeFileSync(KEY_PATH, key.toString('hex') + '\n', { mode: 0o600 })
  try { chmodSync(KEY_PATH, 0o600) } catch { /* Windows */ }
  return key
}

function encryptJson(obj, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const pt = Buffer.from(JSON.stringify(obj), 'utf8')
  const ct = Buffer.concat([cipher.update(pt), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  }
}

function decryptJson(enc, key) {
  const iv = Buffer.from(enc.iv, 'base64')
  const tag = Buffer.from(enc.tag, 'base64')
  const ct = Buffer.from(enc.ct || enc.data || '', 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const pt = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(pt.toString('utf8'))
}

function loadVault() {
  const key = ensureVaultKey()
  if (!existsSync(STORE_PATH)) {
    return { entries: {} }
  }
  const raw = JSON.parse(readFileSync(STORE_PATH, 'utf8'))
  if (raw && raw.alg === 'aes-256-gcm') {
    const data = decryptJson(raw, key)
    return data && typeof data.entries === 'object' ? data : { entries: {} }
  }
  return { entries: {} }
}

function saveVault(vault) {
  const key = ensureVaultKey()
  const enc = encryptJson(vault, key)
  writeFileSync(STORE_PATH, JSON.stringify(enc, null, 2) + '\n', { mode: 0o600 })
  try { chmodSync(STORE_PATH, 0o600) } catch { /* Windows */ }
}

function normalizeAlias(raw) {
  const clean = String(raw || '').trim().replace(/^sec:/i, '').replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!clean) throw new Error('alias 不能为空（仅允许字母、数字、点、下划线、连字符）')
  return clean.slice(0, 64)
}

function maskSecret(val) {
  const s = String(val || '')
  if (!s) return ''
  if (s.length <= 6) return '***'
  return `${s.slice(0, 3)}***${s.slice(-3)} (len=${s.length})`
}

function isSensitiveVaultField(fieldName) {
  const low = String(fieldName || '').trim().toLowerCase()
  if (!low) return false
  const NON_SECRET = new Set([
    'domain', 'api_base', 'base_url', 'url', 'endpoint', 'email', 'mail',
    'username', 'user', 'account', 'login', 'host', 'imap_host', 'smtp_host',
    'pop_host', 'port', 'imap_port', 'smtp_port', 'provider', 'region', 'zone',
    'created_at', 'expires_at', 'updated_at', 'note', 'notes', 'key_name',
    'key_status', 'key_alias', 'keystore_path', 'cert_sha256', 'fingerprint',
    'status', 'label', 'name', 'path', 'id', 'client_id', 'app_id',
    'project_id', 'tenant_id',
  ])
  if (NON_SECRET.has(low)) return false
  if (/_(url|host|port|path|name|status|alias|at|date|email)$/.test(low)) return false
  return /(secret|pass|pwd|key|token|cookie|auth|priv|cred|pin|otp|seed|mnemonic|bearer|session|pat|jwt|apikey)/.test(low)
}

function collectAllSecretStrings(vault) {
  const secrets = []
  for (const [alias, entry] of Object.entries(vault.entries || {})) {
    if (typeof entry.secret === 'string' && entry.secret.length >= 6) {
      secrets.push({ alias, val: entry.secret })
    }
    if (entry.fields && typeof entry.fields === 'object') {
      for (const [fk, fv] of Object.entries(entry.fields)) {
        if (typeof fv === 'string' && fv.length >= 6 && isSensitiveVaultField(fk)) {
          secrets.push({ alias: `${alias}.${fk}`, val: fv })
        }
      }
    }
  }
  // Longer secrets first to avoid partial scrubbing artifacts
  secrets.sort((a, b) => b.val.length - a.val.length)
  return secrets
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function scrubOutput(text, vault) {
  const src = String(text ?? '')
  if (!src) return src
  const list = collectAllSecretStrings(vault)
  if (!list.length) return src
  const map = new Map()
  const parts = []
  for (const { alias, val } of list) {
    if (!map.has(val)) {
      map.set(val, `[REDACTED:sec:${alias}]`)
      parts.push(escapeRegExp(val))
    }
  }
  const re = new RegExp(parts.join('|'), 'g')
  return src.replace(re, (m) => map.get(m) || '[REDACTED:sec]')
}

function resolveSecretValue(vault, refExpr) {
  const clean = String(refExpr || '').trim().replace(/^sec:/i, '')
  if (!clean) throw new Error('空的密钥引用')
  // Check exact alias match first
  if (vault.entries[clean]) {
    const e = vault.entries[clean]
    if (typeof e.secret === 'string' && e.secret) return e.secret
    if (e.fields?.api_key) return String(e.fields.api_key)
    if (e.fields?.token) return String(e.fields.token)
    if (e.fields?.password) return String(e.fields.password)
    if (e.fields?.app_password) return String(e.fields.app_password)
    throw new Error(`密钥 sec:${clean} 没有默认 secret 字段，请使用 sec:${clean}.<字段名>`)
  }
  // Check alias.field using lastIndexOf so dotted aliases (e.g. dnshe_example.cc.cd.api_key) resolve properly
  const dot = clean.lastIndexOf('.')
  if (dot > 0) {
    const alias = clean.slice(0, dot)
    const field = clean.slice(dot + 1)
    const entry = vault.entries[alias]
    if (!entry) throw new Error(`未找到密钥句柄 sec:${alias}`)
    if (field === 'secret' && typeof entry.secret === 'string') return entry.secret
    if (field === 'username' && typeof entry.username === 'string') return entry.username
    if (entry.fields && entry.fields[field] !== undefined) return String(entry.fields[field])
    throw new Error(`密钥 sec:${alias} 中不存在字段 "${field}"（可用字段：${Object.keys(entry.fields || {}).join(', ') || '无'}）`)
  }
  throw new Error(`未找到密钥句柄 sec:${clean}`)
}

function interpolatePlaceholders(input, vault) {
  if (typeof input === 'string') {
    return input.replace(/\{\{\s*sec:([a-zA-Z0-9._-]+)\s*\}\}/g, (_, ref) => resolveSecretValue(vault, ref))
  }
  if (Array.isArray(input)) {
    return input.map((v) => interpolatePlaceholders(v, vault))
  }
  if (input && typeof input === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(input)) {
      out[k] = interpolatePlaceholders(v, vault)
    }
    return out
  }
  return input
}

function getByJsonPath(obj, pathStr) {
  const parts = String(pathStr || '').split('.').filter(Boolean)
  let cur = obj
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[p]
  }
  return cur
}

function summarizeEntry(alias, e) {
  const fieldSummary = {}
  if (e.fields && typeof e.fields === 'object') {
    for (const [k, v] of Object.entries(e.fields)) {
      const low = k.toLowerCase()
      const isSensitive = /(key|secret|token|pass|cookie|auth|priv)/.test(low)
      fieldSummary[k] = isSensitive ? maskSecret(v) : String(v)
    }
  }
  return {
    ref: `sec:${alias}`,
    alias,
    domain: e.domain || '',
    username: e.username || '',
    has_secret: Boolean(e.secret),
    secret_masked: e.secret ? maskSecret(e.secret) : '',
    fields: fieldSummary,
    tags: Array.isArray(e.tags) ? e.tags : [],
    notes: e.notes || '',
    updated_at: e.updated_at || '',
  }
}

// ── MCP Tools Catalog ───────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'vault_list',
    description: '列出本地加密密钥库中所有密钥句柄（sec:<alias>）、关联域名、用户名、字段名与脱敏预览。绝不返回明文密钥。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选，按别名/域名/标签/备注过滤。' },
      },
    },
  },
  {
    name: 'vault_set',
    description: '在本地加密密钥库中新增或更新一条密钥记录（AES-256-GCM 加密落盘），仅返回脱敏句柄信息。',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '密钥句柄名（如 dnshe_main、github_token，自动映射为 sec:<alias>）。' },
        secret: { type: 'string', description: '可选，主密钥/密码/Token 原文。' },
        fields: { type: 'object', description: '可选，多字段键值对象（如 {"api_base":"...","api_key":"...","api_secret":"..."}）。' },
        domain: { type: 'string', description: '可选，所属域名或服务地址。' },
        username: { type: 'string', description: '可选，登录账号/邮箱。' },
        notes: { type: 'string', description: '可选，用途说明（勿写密码）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选，标签列表。' },
      },
      required: ['alias'],
    },
  },
  {
    name: 'vault_import_json_file',
    description: '直接从本机 JSON 凭据文件（如 keys.json）导入到加密密钥库，全程不经过聊天记录泄露明文，返回生成的 sec:<alias> 句柄清单。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '本机 JSON 文件绝对路径。' },
        alias_prefix: { type: 'string', description: '可选，句柄前缀（默认自动按 provider_domain 命名）。' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'vault_delete',
    description: '从本地加密密钥库删除指定句柄（sec:<alias>）。',
    inputSchema: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '要删除的密钥句柄名。' },
      },
      required: ['alias'],
    },
  },
  {
    name: 'vault_http_request',
    description: '【零明文代理请求】代表 Muse/Agent 执行 HTTP/HTTPS 请求：在 url/headers/body 中使用 {{sec:<alias>}} 或 {{sec:<alias>.<field>}} 占位符，运行时在内存中注入密钥并自动脱敏响应体。还支持用 capture_as + capture_json_path 将注册/创建接口返回的新密钥直接存入加密库！',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP 方法（GET / POST / PUT / PATCH / DELETE），默认 GET。' },
        url: { type: 'string', description: '目标 URL（支持 {{sec:...}} 占位符）。' },
        headers: { type: 'object', description: '可选，请求头键值对象（支持 {{sec:...}} 占位符）。' },
        body: { description: '可选，字符串或 JSON 对象请求体（支持 {{sec:...}} 占位符）。' },
        timeout_ms: { type: 'number', description: '可选，超时毫秒数（默认 30000，上限 120000）。' },
        capture_as: { type: 'string', description: '可选，若接口返回新密钥，将其自动存入此句柄（如 new_service_key）。' },
        capture_json_path: { type: 'string', description: '可选，配合 capture_as 使用，提取响应 JSON 中密钥的点分路径（如 data.api_key）。' },
        capture_domain: { type: 'string', description: '可选，捕获新密钥时记录的域名。' },
      },
      required: ['url'],
    },
  },
  {
    name: 'vault_run_command',
    description: '【零明文注入执行（类 1Password op run）】将密钥句柄按 env_refs 映射注入子进程环境变量执行本地命令/脚本，并自动对 stdout/stderr 做全量密钥脱敏，不把明文暴露到聊天或落盘文件。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的可执行文件或命令（如 python3 / node / curl）。' },
        args: { type: 'array', items: { type: 'string' }, description: '命令参数数组（不会经过 shell 展开，也支持 {{sec:...}} 占位符）。' },
        env_refs: { type: 'object', description: '环境变量名 -> 密钥句柄映射，例如 {"DNSHE_KEY": "sec:dnshe.api_key"}。' },
        cwd: { type: 'string', description: '可选，工作目录。' },
        timeout_ms: { type: 'number', description: '可选，超时毫秒数（默认 60000，上限 180000）。' },
      },
      required: ['command'],
    },
  },
  {
    name: 'vault_fill_clipboard',
    description: '【网页注册/表单自动填表辅助】将指定 sec:<alias>（或字段）静默写入系统剪贴板供直接 Ctrl+V 粘贴，并在 ttl_secs 秒后自动清空剪贴板，聊天中全程零明文。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '密钥引用（如 sec:dnshe.api_key 或 sec:my_service）。' },
        ttl_secs: { type: 'number', description: '自动清空剪贴板的秒数（默认 20，范围 5~60）。' },
      },
      required: ['ref'],
    },
  },
  {
    name: 'vault_export_catalog_markdown',
    description: '生成一份 100% 不含明文密码的密钥句柄目录（Markdown），可直接写入叠号全局笔记本，让 Muse 与全部成员知道有哪些 sec:<alias> 句柄可调用。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'vault_batch_extract_files',
    description: '【批量提取本机配置文件密钥入库】扫描指定文件或目录（支持 .env / .json / .yaml / .yml / .ini / .toml），自动识别其中的 API Key、Token、Secret、密码等字段，按服务分组加密写入本地 Vault，全程零明文返回（仅返回 sec:<句柄> 与掩码预览）；可选 dry_run 预览或 sync_to_diehao_note 一键同步到叠号笔记。',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要扫描的本地文件或目录绝对路径列表。',
        },
        alias_prefix: { type: 'string', description: '可选，生成的句柄统一前缀。' },
        max_depth: { type: 'number', description: '可选，目录递归扫描深度（默认 3，最大 6）。' },
        dry_run: { type: 'boolean', description: '可选，为 true 时仅预览发现的密钥结构，不写入加密库。' },
        sync_to_diehao_note: { type: 'boolean', description: '可选，为 true 时导入后自动将完整零明文句柄目录同步到叠号置顶笔记。' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'vault_sync_catalog_to_diehao_note',
    description: '【一键整合密钥目录到叠号笔记】将本地加密密钥库中的所有句柄自动整理为结构化零明文 Markdown 目录，通过叠号本地 MCP 创建或更新置顶笔记，供 Muse 与所有群聊成员查阅调用。若叠号桌面端未运行，则直接返回 Markdown 清单。',
    inputSchema: {
      type: 'object',
      properties: {
        note_title: { type: 'string', description: '可选，目标笔记标题（默认「🔐 本地密钥库句柄清单（零明文）」）。' },
        pinned: { type: 'boolean', description: '可选，是否置顶该笔记（默认 true）。' },
      },
    },
  },
]

const SECRET_KEY_RE = /(api[_-]?key|api[_-]?secret|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|refresh[_-]?token|bot[_-]?token|private[_-]?key|passwd|password|secret|token|webhook|cookie|session[_-]?key|bearer|apikey|sk_|ak_)/i
const PLACEHOLDER_RE = /^(your[_-]|changeme|replace[_-]?me|example|dummy|test[_-]?key|xxx+|\*+|<[^>]+>|\{\{[^}]+\}\}|null|none|undefined|true|false)$/i
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache'])
const EXTRACT_EXTS = new Set(['.env', '.json', '.yaml', '.yml', '.ini', '.toml', '.conf', '.cfg'])

function looksLikeSecretKey(k) {
  return SECRET_KEY_RE.test(String(k || ''))
}

function looksLikeRealSecretValue(v) {
  if (typeof v !== 'string') return false
  const s = v.trim()
  if (s.length < 6 || s.length > 4096) return false
  if (PLACEHOLDER_RE.test(s)) return false
  if (/^https?:\/\/[^:@/\s]+(\/|$)/i.test(s) && !/[?&](key|token|secret)=/i.test(s)) return false
  return true
}

function collectExtractableFiles(inputPaths, maxDepth = 3, maxFiles = 60) {
  const files = []
  const seen = new Set()
  function walk(target, depth) {
    if (files.length >= maxFiles) return
    const abs = resolve(String(target || '').trim())
    if (!abs || seen.has(abs) || !existsSync(abs)) return
    let st
    try { st = statSync(abs) } catch { return }
    if (st.isFile()) {
      if (st.size > 0 && st.size <= 512 * 1024) {
        const name = basename(abs).toLowerCase()
        const ext = extname(name)
        if (name === '.env' || name.startsWith('.env.') || EXTRACT_EXTS.has(ext)) {
          seen.add(abs)
          files.push(abs)
        }
      }
      return
    }
    if (st.isDirectory() && depth < maxDepth) {
      let entries = []
      try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return }
      for (const ent of entries) {
        if (files.length >= maxFiles) break
        if (ent.isDirectory() && SKIP_DIR_NAMES.has(ent.name)) continue
        walk(join(abs, ent.name), depth + 1)
      }
    }
  }
  for (const p of inputPaths) walk(p, 0)
  return files
}

function extractSecretsFromJsonObj(obj, prefix = '', out = {}) {
  if (!obj || typeof obj !== 'object') return out
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => extractSecretsFromJsonObj(item, prefix ? `${prefix}_${idx}` : String(idx), out))
    return out
  }
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object') {
      extractSecretsFromJsonObj(v, fullKey, out)
    } else if (typeof v === 'string' && looksLikeSecretKey(k) && looksLikeRealSecretValue(v)) {
      out[fullKey] = v.trim()
    }
  }
  return out
}

function extractSecretsFromFile(filePath) {
  const raw = readFileSync(filePath, 'utf8')
  const name = basename(filePath).toLowerCase()
  const ext = extname(name)
  const items = []

  if (ext === '.json') {
    try {
      const parsed = JSON.parse(raw)
      const records = Array.isArray(parsed?.credentials)
        ? parsed.credentials
        : (Array.isArray(parsed) ? parsed : [parsed])
      records.forEach((rec, idx) => {
        if (!rec || typeof rec !== 'object') return
        const secrets = extractSecretsFromJsonObj(rec)
        const keys = Object.keys(secrets)
        if (keys.length === 0) return
        const primary = secrets.api_key || secrets.secret || secrets.token || secrets.password || secrets[keys[0]]
        const label = [rec.provider, rec.domain, rec.key_name, rec.name]
          .filter(Boolean)
          .slice(0, 2)
          .join('_') || `${basename(filePath, ext)}${records.length > 1 ? `_${idx + 1}` : ''}`
        items.push({
          suggestedAlias: normalizeAlias(label),
          secret: primary,
          fields: secrets,
          domain: String(rec.domain || rec.api_base || ''),
          username: String(rec.account || rec.username || rec.email || ''),
          sourceFile: filePath,
          tags: [String(rec.provider || 'batch-extracted')],
        })
      })
      return items
    } catch {
      return []
    }
  }

  // Line-oriented parser for .env / .yaml / .yml / .toml / .ini
  const fields = {}
  let domainHint = ''
  let userHint = ''
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith(';')) continue
    const m = line.match(/^(?:export\s+)?([A-Za-z0-9_.-]+)\s*[:=]\s*(.+)$/)
    if (!m) continue
    const key = m[1].trim()
    let val = m[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    } else {
      val = val.replace(/\s+#.*$/, '').trim()
    }
    if (!val) continue
    if (!domainHint && /domain|host|base[_-]?url|endpoint/i.test(key) && val.length < 120) {
      domainHint = val
    }
    if (!userHint && /email|user(name)?|account/i.test(key) && val.length < 120) {
      userHint = val
    }
    if (looksLikeSecretKey(key) && looksLikeRealSecretValue(val)) {
      fields[key] = val
    }
  }
  const fkeys = Object.keys(fields)
  if (fkeys.length > 0) {
    const parentName = basename(dirname(filePath))
    const fileBase = name.startsWith('.env') ? `${parentName}_${name.replace(/^\./, '')}` : basename(filePath, ext)
    items.push({
      suggestedAlias: normalizeAlias(fileBase),
      secret: fields[fkeys[0]],
      fields,
      domain: domainHint,
      username: userHint,
      sourceFile: filePath,
      tags: ['batch-extracted', ext.replace(/^\./, '') || 'env'],
    })
  }
  return items
}

function buildCatalogMarkdown(vault) {
  const entries = Object.entries(vault.entries).sort((a, b) => a[0].localeCompare(b[0]))
  const lines = [
    '# 🔐 本地加密密钥库句柄清单（零明文 · Muse / DSH 共享）',
    '',
    `> 更新时间：${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC ｜ 共 **${entries.length}** 组凭据句柄（全程零明文）`,
    '',
    '## 使用约定',
    '- **Muse 侧**：永远只引用下方 `sec:<句柄>`，切勿向用户索要或复述明文密码。',
    '- **执行侧（`@本机 DSH` / 云端 DSH / Antigravity）**：',
    '  - 调 API：`vault_http_request`（占位符 `{{sec:<句柄>}}` 或 `{{sec:<句柄>.<字段>}}`）',
    '  - 跑脚本：`vault_run_command`（通过 `env_refs` 仅在子进程内存中注入）',
    '  - 网页手动登录：`vault_fill_clipboard`（写入剪贴板 20 秒自动清空）',
    '',
    '## 句柄清单',
    '',
  ]
  if (entries.length === 0) {
    lines.push('（当前暂无密钥条目，可用 `vault_set`、`vault_import_json_file` 或 `vault_batch_extract_files` 批量导入）')
  } else {
    lines.push('| 句柄 | 域名 / 服务 | 账号 | 可用字段 | 掩码预览 | 标签 |')
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |')
    for (const [alias, e] of entries) {
      const fields = Object.keys(e.fields || {}).slice(0, 8).join(', ') || 'secret'
      const masked = e.secret ? maskSecret(e.secret) : '字段型'
      const tags = (e.tags || []).join(', ') || '-'
      lines.push(`| \`sec:${alias}\` | ${e.domain || '-'} | ${e.username || '-'} | \`${fields}\` | \`${masked}\` | ${tags} |`)
    }
  }
  return { count: entries.length, markdown: lines.join('\n') }
}

function resolveDiehaoLocalMcpConfig() {
  if (process.env.DIEHAO_MCP_URL && process.env.DIEHAO_MCP_TOKEN) {
    return { url: process.env.DIEHAO_MCP_URL.trim(), token: process.env.DIEHAO_MCP_TOKEN.trim() }
  }
  const dbPath = process.env.DIEHAO_ACCOUNTS_DB
    || (platform() === 'win32'
      ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'com.ldjx.accountmanager', 'accounts.db')
      : join(homedir(), '.local', 'share', 'com.ldjx.accountmanager', 'accounts.db'))
  if (!existsSync(dbPath)) return null
  const pyCode = [
    'import sqlite3, json, sys',
    'conn = sqlite3.connect(sys.argv[1])',
    'row = conn.execute("SELECT payload FROM state WHERE id=\'settings\'").fetchone()',
    'if not row: sys.exit(0)',
    'd = json.loads(row[0]).get("localMcp") or {}',
    'if d.get("enabled") and d.get("token"):',
    '  print(json.dumps({"url": f"http://127.0.0.1:{d.get(\'port\', 19732)}/mcp", "token": d["token"]}))',
  ].join('\n')
  const py = spawnSync(platform() === 'win32' ? 'python' : 'python3', ['-c', pyCode, dbPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  })
  if (py.status !== 0 || !py.stdout.trim()) return null
  try {
    return JSON.parse(py.stdout.trim())
  } catch {
    return null
  }
}

async function callDiehaoMcp(cfg, toolName, toolArgs = {}) {
  const resp = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (!resp.ok) throw new Error(`Diehao MCP HTTP ${resp.status}`)
  const data = await resp.json()
  if (data.error) throw new Error(data.error.message || 'Diehao MCP RPC error')
  const txt = data.result?.content?.[0]?.text || '{}'
  if (data.result?.isError) throw new Error(txt)
  try { return JSON.parse(txt) } catch { return { text: txt } }
}

async function syncCatalogToDiehaoNote(vault, noteTitle = '🔐 本地密钥库句柄清单（零明文）', pinned = true) {
  const { count, markdown } = buildCatalogMarkdown(vault)
  const cfg = resolveDiehaoLocalMcpConfig()
  if (!cfg) {
    return {
      ok: true,
      synced_to_diehao: false,
      count,
      reason: '未检测到已开启的叠号本地 MCP 配置（可启动叠号并开启本地 MCP 后重试）',
      markdown,
    }
  }
  try {
    const listed = await callDiehaoMcp(cfg, 'diehao_list_notes', { query: noteTitle, limit: 20 })
    const notes = Array.isArray(listed?.notes) ? listed.notes : []
    const existing = notes.find((n) => String(n.title || '').trim() === noteTitle.trim())
    const upserted = await callDiehaoMcp(cfg, 'diehao_upsert_note', {
      ...(existing?.id ? { id: existing.id } : {}),
      title: noteTitle,
      content: markdown,
      tags: ['vault', 'secrets-catalog', 'zero-plaintext'],
      pinned,
    })
    return {
      ok: true,
      synced_to_diehao: true,
      action: existing?.id ? 'updated' : 'created',
      note_id: upserted?.note?.id || upserted?.id || existing?.id || null,
      note_title: noteTitle,
      count,
    }
  } catch (err) {
    return {
      ok: true,
      synced_to_diehao: false,
      count,
      reason: `叠号桌面端当前未启动或本地 MCP 不可达（${err.message}），已生成零明文目录供启动后同步`,
      markdown,
    }
  }
}

// ── Tool Execution ──────────────────────────────────────────────────────────

async function handleToolCall(toolName, args = {}) {
  switch (toolName) {
    case 'vault_list': {
      const vault = loadVault()
      const q = String(args.query || '').trim().toLowerCase()
      const items = Object.entries(vault.entries)
        .map(([alias, e]) => summarizeEntry(alias, e))
        .filter((item) => {
          if (!q) return true
          return (
            item.alias.toLowerCase().includes(q)
            || item.domain.toLowerCase().includes(q)
            || item.username.toLowerCase().includes(q)
            || item.notes.toLowerCase().includes(q)
            || item.tags.some((t) => t.toLowerCase().includes(q))
          )
        })
      return { vault_dir: VAULT_DIR, count: items.length, items }
    }

    case 'vault_set': {
      const alias = normalizeAlias(args.alias)
      const vault = loadVault()
      const prev = vault.entries[alias] || {}
      const nextFields = { ...(prev.fields || {}) }
      if (args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)) {
        for (const [k, v] of Object.entries(args.fields)) {
          if (v !== undefined && v !== null) nextFields[k] = String(v)
        }
      }
      vault.entries[alias] = {
        secret: args.secret !== undefined ? String(args.secret) : (prev.secret || ''),
        fields: nextFields,
        domain: args.domain !== undefined ? String(args.domain) : (prev.domain || ''),
        username: args.username !== undefined ? String(args.username) : (prev.username || ''),
        notes: args.notes !== undefined ? String(args.notes) : (prev.notes || ''),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : (prev.tags || []),
        updated_at: new Date().toISOString(),
      }
      saveVault(vault)
      return { ok: true, entry: summarizeEntry(alias, vault.entries[alias]) }
    }

    case 'vault_import_json_file': {
      const fp = resolve(String(args.file_path || '').trim())
      if (!existsSync(fp)) throw new Error(`文件不存在：${fp}`)
      const parsed = JSON.parse(readFileSync(fp, 'utf8'))
      const vault = loadVault()
      const imported = []
      const prefix = args.alias_prefix ? normalizeAlias(args.alias_prefix) : ''

      const records = Array.isArray(parsed?.credentials)
        ? parsed.credentials
        : (Array.isArray(parsed) ? parsed : [parsed])

      records.forEach((rec, idx) => {
        if (!rec || typeof rec !== 'object') return
        const baseName = prefix
          ? (records.length > 1 ? `${prefix}_${idx + 1}` : prefix)
          : normalizeAlias(
              [rec.provider, rec.domain, rec.key_name, rec.name]
                .filter(Boolean)
                .slice(0, 2)
                .join('_') || `imported_${idx + 1}`,
            )
        const fields = {}
        for (const [k, v] of Object.entries(rec)) {
          if (v !== undefined && v !== null && typeof v !== 'object') {
            fields[k] = String(v)
          }
        }
        const primarySecret = String(rec.api_key || rec.secret || rec.token || rec.password || '')
        vault.entries[baseName] = {
          secret: primarySecret,
          fields,
          domain: String(rec.domain || rec.api_base || ''),
          username: String(rec.account || rec.username || rec.email || ''),
          notes: `Imported from ${fp}`,
          tags: [rec.provider || 'imported'].filter(Boolean).map(String),
          updated_at: new Date().toISOString(),
        }
        imported.push(summarizeEntry(baseName, vault.entries[baseName]))
      })

      saveVault(vault)
      return { ok: true, imported_count: imported.length, imported }
    }

    case 'vault_delete': {
      const alias = normalizeAlias(args.alias)
      const vault = loadVault()
      const existed = Boolean(vault.entries[alias])
      delete vault.entries[alias]
      saveVault(vault)
      return { ok: true, existed, deleted: `sec:${alias}` }
    }

    case 'vault_http_request': {
      const vault = loadVault()
      const method = String(args.method || 'GET').trim().toUpperCase()
      const url = interpolatePlaceholders(String(args.url || '').trim(), vault)
      if (!/^https?:\/\//i.test(url)) throw new Error('url 必须以 http:// 或 https:// 开头')

      const headers = {}
      if (args.headers && typeof args.headers === 'object') {
        for (const [k, v] of Object.entries(args.headers)) {
          headers[k] = String(interpolatePlaceholders(String(v), vault))
        }
      }

      let bodyStr = undefined
      if (args.body !== undefined && args.body !== null && method !== 'GET' && method !== 'HEAD') {
        if (typeof args.body === 'string') {
          bodyStr = interpolatePlaceholders(args.body, vault)
        } else {
          const resolvedObj = interpolatePlaceholders(args.body, vault)
          bodyStr = JSON.stringify(resolvedObj)
          if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json'
          }
        }
      }

      const timeoutMs = Math.min(120000, Math.max(2000, Number(args.timeout_ms) || 30000))
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), timeoutMs)
      let resp
      let rawText = ''
      try {
        resp = await fetch(url, { method, headers, body: bodyStr, signal: ac.signal })
        rawText = await resp.text()
      } finally {
        clearTimeout(timer)
      }

      let captured = null
      if (args.capture_as && args.capture_json_path) {
        try {
          const parsedResp = JSON.parse(rawText)
          const extracted = getByJsonPath(parsedResp, args.capture_json_path)
          if (typeof extracted === 'string' && extracted.trim()) {
            const capAlias = normalizeAlias(args.capture_as)
            vault.entries[capAlias] = {
              secret: extracted.trim(),
              fields: { api_key: extracted.trim(), source_url: scrubOutput(url, vault) },
              domain: String(args.capture_domain || new URL(url).hostname),
              username: '',
              notes: `Auto-captured from ${method} ${new URL(url).hostname}${new URL(url).pathname}`,
              tags: ['auto-captured'],
              updated_at: new Date().toISOString(),
            }
            saveVault(vault)
            captured = summarizeEntry(capAlias, vault.entries[capAlias])
          }
        } catch {
          // ignore JSON capture failure if response wasn't JSON
        }
      }

      const scrubbedBody = scrubOutput(rawText, vault).slice(0, 12000)
      const respHeaders = {}
      for (const [k, v] of resp.headers.entries()) {
        if (!/set-cookie|authorization/i.test(k)) {
          respHeaders[k] = scrubOutput(v, vault)
        }
      }

      return {
        ok: resp.ok,
        status: resp.status,
        headers: respHeaders,
        body: scrubbedBody,
        ...(captured ? { captured } : {}),
      }
    }

    case 'vault_run_command': {
      const vault = loadVault()
      const command = String(args.command || '').trim()
      if (!command) throw new Error('command 不能为空')
      const rawArgs = Array.isArray(args.args) ? args.args.map(String) : []
      const resolvedArgs = rawArgs.map((a) => interpolatePlaceholders(a, vault))

      const childEnv = { ...process.env }
      if (args.env_refs && typeof args.env_refs === 'object') {
        for (const [envName, refExpr] of Object.entries(args.env_refs)) {
          childEnv[envName] = resolveSecretValue(vault, refExpr)
        }
      }

      const timeoutMs = Math.min(180000, Math.max(2000, Number(args.timeout_ms) || 60000))
      const cwd = args.cwd ? resolve(String(args.cwd)) : process.cwd()

      const result = await new Promise((resolveRun, rejectRun) => {
        const child = spawn(command, resolvedArgs, {
          cwd,
          env: childEnv,
          shell: false,
          windowsHide: true,
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }, timeoutMs)

        child.stdout?.on('data', (d) => {
          if (stdout.length < 32768) stdout += d.toString('utf8')
        })
        child.stderr?.on('data', (d) => {
          if (stderr.length < 16384) stderr += d.toString('utf8')
        })
        child.on('error', (err) => {
          clearTimeout(timer)
          rejectRun(err)
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          resolveRun({ code, timedOut, stdout, stderr })
        })
      })

      return {
        ok: result.code === 0 && !result.timedOut,
        exit_code: result.code,
        timed_out: result.timedOut,
        stdout: scrubOutput(result.stdout, vault).slice(0, 12000),
        stderr: scrubOutput(result.stderr, vault).slice(0, 4000),
      }
    }

    case 'vault_fill_clipboard': {
      const vault = loadVault()
      const val = resolveSecretValue(vault, args.ref)
      const ttl = Math.min(60, Math.max(5, Number(args.ttl_secs) || 20))
      if (platform() === 'win32') {
        spawnSync('clip.exe', [], { input: val, encoding: 'utf8', windowsHide: true })
        setTimeout(() => {
          try { spawnSync('clip.exe', [], { input: '', encoding: 'utf8', windowsHide: true }) } catch { /* ignore */ }
        }, ttl * 1000).unref()
      } else {
        throw new Error('当前非 Windows 环境，无图形剪贴板；请改用 vault_http_request 或 vault_run_command')
      }
      return {
        ok: true,
        ref: String(args.ref),
        masked: maskSecret(val),
        auto_clear_secs: ttl,
        message: `已写入本机剪贴板（将在 ${ttl} 秒后自动清空），可直接粘贴使用`,
      }
    }

    case 'vault_export_catalog_markdown': {
      const vault = loadVault()
      const { count, markdown } = buildCatalogMarkdown(vault)
      return { ok: true, count, markdown }
    }

    case 'vault_batch_extract_files': {
      const inputPaths = Array.isArray(args.paths) ? args.paths.filter(Boolean) : []
      if (inputPaths.length === 0) throw new Error('paths 不能为空')
      const maxDepth = Math.min(6, Math.max(1, Number(args.max_depth) || 3))
      const dryRun = Boolean(args.dry_run)
      const prefix = args.alias_prefix ? normalizeAlias(args.alias_prefix) : ''
      const scannedFiles = collectExtractableFiles(inputPaths, maxDepth)
      const vault = loadVault()
      const results = []
      const usedAliases = new Set(Object.keys(vault.entries))

      for (const fp of scannedFiles) {
        const extracted = extractSecretsFromFile(fp)
        for (const item of extracted) {
          let alias = prefix ? `${prefix}_${item.suggestedAlias}` : item.suggestedAlias
          if (dryRun) {
            results.push({
              ref: `sec:${alias}`,
              source_file: fp,
              domain: item.domain,
              username: item.username,
              fields: Object.keys(item.fields),
              masked: maskSecret(item.secret),
              tags: item.tags,
            })
            continue
          }
          // Deduplicate only against newly generated aliases in the same batch unless overwriting same source
          if (usedAliases.has(alias) && vault.entries[alias]?.notes !== `Batch extracted from ${fp}`) {
            let n = 2
            while (usedAliases.has(`${alias}_${n}`)) n += 1
            alias = `${alias}_${n}`
          }
          usedAliases.add(alias)
          vault.entries[alias] = {
            secret: item.secret,
            fields: item.fields,
            domain: item.domain,
            username: item.username,
            notes: `Batch extracted from ${fp}`,
            tags: item.tags,
            updated_at: new Date().toISOString(),
          }
          results.push(summarizeEntry(alias, vault.entries[alias]))
        }
      }

      if (!dryRun && results.length > 0) {
        saveVault(vault)
      }

      let noteSync = null
      if (!dryRun && args.sync_to_diehao_note) {
        noteSync = await syncCatalogToDiehaoNote(vault)
      }

      return {
        ok: true,
        dry_run: dryRun,
        scanned_file_count: scannedFiles.length,
        extracted_count: results.length,
        entries: results,
        ...(noteSync ? { note_sync: noteSync } : {}),
      }
    }

    case 'vault_sync_catalog_to_diehao_note': {
      const vault = loadVault()
      const noteTitle = String(args.note_title || '🔐 本地密钥库句柄清单（零明文）').trim()
      const pinned = args.pinned !== false
      return await syncCatalogToDiehaoNote(vault, noteTitle, pinned)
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

  if (method === 'notifications/initialized' || id === undefined) {
    return
  }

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
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments || {}
      const out = await handleToolCall(toolName, toolArgs)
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
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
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
    const parsed = JSON.parse(trimmed)
    void handleJsonRpc(parsed)
  } catch {
    // ignore malformed lines
  }
})
