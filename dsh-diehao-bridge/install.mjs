#!/usr/bin/env node
/**
 * Cross-platform installer for dsh-diehao-bridge.
 *
 * Usage:
 *   node install.mjs --profile web --node-id cloud-node-a --node-name "Cloud DSH Node A" --cwd /root/Assistant --port 18790
 *   node install.mjs --profile desktop --profile web --node-id local-win --node-name "本机 DSH" --cwd /path/to/workspace --port 18790
 */

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const out = { profiles: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--profile') out.profiles.push(argv[++i])
    else if (a === '--dsh-home') out.dshHome = argv[++i]
    else if (a === '--node-id') out.nodeId = argv[++i]
    else if (a === '--node-name') out.nodeName = argv[++i]
    else if (a === '--role-summary') out.roleSummary = argv[++i]
    else if (a === '--cwd') out.cwd = argv[++i]
    else if (a === '--port') out.port = Number.parseInt(argv[++i], 10)
    else if (a === '--host') out.host = argv[++i]
    else if (a === '--token') out.token = argv[++i]
    else if (a === '--provider') out.provider = argv[++i]
    else if (a === '--model') out.model = argv[++i]
    else if (a === '--preset') out.agentPreset = argv[++i]
    else if (a === '--reasoning') out.reasoningEffort = argv[++i]
  }
  if (out.profiles.length === 0) out.profiles = ['web']
  return out
}

const args = parseArgs(process.argv.slice(2))
const dshHome = resolve(args.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
const pluginDest = join(dshHome, 'plugins', 'dsh-diehao-bridge')

// 1. Copy plugin files into $DSH_HOME/plugins/dsh-diehao-bridge (skip if already running from pluginDest)
mkdirSync(pluginDest, { recursive: true })
if (resolve(__dirname) !== resolve(pluginDest)) {
  for (const fname of ['package.json', 'cordis.patch.yml', 'index.js', 'prompts.js', 'lazy-bridge-proxy.mjs', 'butler-prompt.md', 'README.md']) {
    const src = join(__dirname, fname)
    if (existsSync(src)) {
      writeFileSync(join(pluginDest, fname), readFileSync(src))
    }
  }
  console.log(`[install] copied plugin files -> ${pluginDest}`)
} else {
  console.log(`[install] running in-place at ${pluginDest}`)
}
// Ensure hot-reloadable butler prompt exists in $DSH_HOME/diehao-butler-prompt.md
const butlerPromptDest = join(dshHome, 'diehao-butler-prompt.md')
const butlerPromptSrc = join(__dirname, 'butler-prompt.md')
if (existsSync(butlerPromptSrc) && !existsSync(butlerPromptDest)) {
  writeFileSync(butlerPromptDest, readFileSync(butlerPromptSrc))
  console.log(`[install] seeded butler prompt -> ${butlerPromptDest}`)
}

// 2. Write or merge $DSH_HOME/diehao-bridge.json
const cfgPath = join(dshHome, 'diehao-bridge.json')
let existing = {}
if (existsSync(cfgPath)) {
  try {
    existing = JSON.parse(readFileSync(cfgPath, 'utf8'))
  } catch {
    existing = {}
  }
}
const mergedCfg = {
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
  ...existing,
}
if (args.nodeId !== undefined) mergedCfg.nodeId = args.nodeId
if (args.nodeName !== undefined) mergedCfg.nodeName = args.nodeName
if (args.roleSummary !== undefined) mergedCfg.roleSummary = args.roleSummary
if (args.cwd !== undefined) mergedCfg.cwd = args.cwd
if (args.port !== undefined && Number.isFinite(args.port)) mergedCfg.port = args.port
if (args.host !== undefined) mergedCfg.host = args.host
if (args.provider !== undefined) mergedCfg.provider = args.provider
if (args.model !== undefined) mergedCfg.model = args.model
if (args.agentPreset !== undefined) mergedCfg.agentPreset = args.agentPreset
if (args.reasoningEffort !== undefined) mergedCfg.reasoningEffort = args.reasoningEffort
if (args.token) mergedCfg.token = args.token
if (!mergedCfg.token || mergedCfg.token.length < 16) {
  mergedCfg.token = `dshb_${randomBytes(24).toString('hex')}`
}
writeFileSync(cfgPath, JSON.stringify(mergedCfg, null, 2) + '\n', { mode: 0o600 })
console.log(`[install] updated config -> ${cfgPath} (port=${mergedCfg.port}, nodeId=${mergedCfg.nodeId})`)

// 3. Register plugin in each requested DSH profile (package.json + node_modules link)
for (const profile of args.profiles) {
  const profileDir = join(dshHome, 'profiles', profile)
  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) {
    console.warn(`[install] skip profile "${profile}": ${pkgPath} not found`)
    continue
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dependencies = pkg.dependencies || {}
  pkg.dependencies['dsh-diehao-bridge'] = 'file:../../plugins/dsh-diehao-bridge'
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!pkg.dsh.profile.bundles.includes('dsh-diehao-bridge')) {
    pkg.dsh.profile.bundles.push('dsh-diehao-bridge')
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  // Also ensure profiles/<profile>/node_modules/dsh-diehao-bridge resolves cleanly without needing pnpm network
  const nmDir = join(profileDir, 'node_modules')
  mkdirSync(nmDir, { recursive: true })
  const nmTarget = join(nmDir, 'dsh-diehao-bridge')
  try {
    rmSync(nmTarget, { recursive: true, force: true })
  } catch {
    // ignore
  }
  try {
    symlinkSync(pluginDest, nmTarget, process.platform === 'win32' ? 'junction' : 'dir')
    console.log(`[install] linked ${nmTarget} -> ${pluginDest}`)
  } catch {
    cpSync(pluginDest, nmTarget, { recursive: true })
    console.log(`[install] copied ${nmTarget} <- ${pluginDest}`)
  }
  console.log(`[install] enabled dsh-diehao-bridge in profile "${profile}"`)
}
