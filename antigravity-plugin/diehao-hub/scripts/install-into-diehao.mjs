#!/usr/bin/env node
/**
 * One-click installer: registers local Google Antigravity (`agy-diehao-wrapper.mjs`)
 * into local Diehao (`accounts.db`) as a `local_cli` external agent.
 *
 * Note: Close Diehao before running this script, then reopen Diehao so it loads the new member.
 *
 * Usage:
 *   node scripts/install-into-diehao.mjs [--name "Antigravity（本机）"] [--model gemini-4-neon-medium] [--workdir /path/to/workspace]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WRAPPER_PATH = path.join(__dirname, 'agy-diehao-wrapper.mjs');
const AGENT_ID = 'a904f8c0-6e72-4d1b-9a21-00000000a671';

function parseArgs(argv) {
  const opts = {
    name: 'Antigravity（本机）',
    model: '',
    workdir: process.cwd(),
    db: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' && argv[i + 1]) opts.name = argv[++i];
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--workdir' && argv[i + 1]) opts.workdir = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.db = argv[++i];
  }
  return opts;
}

function findDiehaoDb(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const dirs =
    process.platform === 'win32'
      ? [
          path.join(process.env.APPDATA || '', 'com.ldjx.accountmanager'),
          path.join(process.env.APPDATA || '', 'com.zoo98.diehao'),
        ]
      : process.platform === 'darwin'
        ? [
            path.join(os.homedir(), 'Library', 'Application Support', 'com.ldjx.accountmanager'),
            path.join(os.homedir(), 'Library', 'Application Support', 'com.zoo98.diehao'),
          ]
        : [
            path.join(os.homedir(), '.local', 'share', 'com.ldjx.accountmanager'),
            path.join(os.homedir(), '.local', 'share', 'com.zoo98.diehao'),
          ];
  for (const d of dirs) {
    const cand = path.join(d, 'accounts.db');
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error(`Diehao accounts.db not found. Checked: ${dirs.join(', ')}`);
}

const opts = parseArgs(process.argv.slice(2));
const dbPath = findDiehaoDb(opts.db);
const args = [WRAPPER_PATH];
if (opts.model) args.push('--model', opts.model);

const record = {
  id: AGENT_ID,
  kind: 'local_cli',
  name: opts.name,
  baseUrl: '',
  apiKey: '',
  model: '',
  command: process.execPath,
  args,
  workdir: opts.workdir,
  createdAtMs: Date.now(),
  providerPreset: '',
  supportsVision: false,
  enableComputerUse: false,
  systemPrompt:
    '你是运行在叠号（Diehao）中的本机 Google Antigravity Agent。你已获主人充分授权，拥有本机文件读写、终端命令执行以及叠号 MCP（diehao-hub-bridge / diehao-hub-vault）能力。收到任务直接执行并给出简洁、结构化的实测结果；点名报到时简短回复即可。',
};

const pyScript = `
import sqlite3, json, sys, shutil, os, ctypes
db_path, agent_id, payload_str = sys.argv[1], sys.argv[2], sys.argv[3]
shutil.copy2(db_path, db_path + '.bak-agy')
conn = sqlite3.connect(db_path)
cur = conn.cursor()
rec = json.loads(payload_str)

# On Windows, Diehao UI splits LocalCli args on whitespace when editing an agent.
# Convert any parent directory containing spaces to its 8.3 short path while keeping lowercase .mjs!
if os.name == 'nt' and rec.get('args'):
    p = rec['args'][0]
    if ' ' in p and os.path.exists(p):
        parent, fname = os.path.split(p)
        buf = ctypes.create_unicode_buffer(512)
        if ctypes.windll.kernel32.GetShortPathNameW(parent, buf, 512) > 0 and ' ' not in buf.value:
            rec['args'][0] = os.path.join(buf.value, fname)

# Preserve local host device binding if settings.webdav has syncDeviceId
row = cur.execute("SELECT payload FROM state WHERE id = 'settings'").fetchone()
if row and row[0]:
    st = json.loads(row[0])
    dev_id = (st.get('webdav') or {}).get('syncDeviceId')
    if dev_id:
        rec['hostDeviceId'] = dev_id

existing = cur.execute('SELECT position, payload FROM external_agents WHERE id = ?', (agent_id,)).fetchone()
if existing:
    try:
        old = json.loads(existing[1])
        for keep_key in ('avatarUrl', 'hostDeviceId', 'hostDeviceName'):
            if old.get(keep_key) and not rec.get(keep_key):
                rec[keep_key] = old[keep_key]
    except Exception:
        pass
    cur.execute('UPDATE external_agents SET payload = ? WHERE id = ?', (json.dumps(rec, ensure_ascii=False), agent_id))
    action = 'updated'
else:
    max_pos = cur.execute('SELECT COALESCE(MAX(position), -1) FROM external_agents').fetchone()[0]
    cur.execute('INSERT INTO external_agents (owner, id, position, payload) VALUES (?, ?, ?, ?)', ('', agent_id, max_pos + 1, json.dumps(rec, ensure_ascii=False)))
    action = 'inserted'
conn.commit()
conn.close()
print(f'OK:{action}:{rec["name"]}:{rec["args"][0]}')
`;

const pyBin = process.platform === 'win32' ? 'python' : 'python3';
const out = execFileSync(pyBin, ['-c', pyScript, dbPath, AGENT_ID, JSON.stringify(record)], {
  encoding: 'utf8',
});
console.log(out.trim());
console.log('Done! Please restart Diehao if it was running.');
