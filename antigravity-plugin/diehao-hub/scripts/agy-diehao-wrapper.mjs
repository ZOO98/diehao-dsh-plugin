#!/usr/bin/env node
/**
 * Diehao LocalCli -> Google Antigravity CLI (`agy`) bridge wrapper.
 * Packaged inside the `diehao-hub` Antigravity plugin (`scripts/agy-diehao-wrapper.mjs`).
 *
 * Features:
 * - Cross-platform auto-discovery of `agy` binary (or override via `AGY_CLI_BIN`).
 * - Reads arbitrary multi-line UTF-8 prompts from stdin (avoids Windows quote escaping issues).
 * - Automatically spills oversized prompts (>24 KB) to a temporary file so Windows' 32 KB
 *   CreateProcess command-line limit is never hit.
 * - Streams clean stdout back to Diehao and suppresses non-fatal stderr warnings on exit code 0.
 * - Zero idle RAM: spawns `agy` on demand and exits cleanly after replying.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveAgyBin() {
  if (process.env.AGY_CLI_BIN && fs.existsSync(process.env.AGY_CLI_BIN)) {
    return process.env.AGY_CLI_BIN;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'agy-cli', 'agy.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'agy-cli', 'agy.exe'),
          path.join(os.homedir(), '.local', 'bin', 'agy.exe'),
        ]
      : [
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy',
          path.join(os.homedir(), '.local', 'bin', 'agy'),
        ];

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function resolveTmpDir() {
  if (process.env.DIEHAO_AGY_TMP_DIR) return process.env.DIEHAO_AGY_TMP_DIR;
  if (process.platform === 'win32' && fs.existsSync('D:\\tmp')) return 'D:\\tmp';
  return os.tmpdir();
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function parseExtraArgs(argv) {
  const extra = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (
      (a === '--model' || a === '--effort' || a === '--print-timeout' || a === '--agent') &&
      i + 1 < argv.length
    ) {
      extra.push(a, argv[++i]);
    }
  }
  return extra;
}

async function main() {
  const agyBin = resolveAgyBin();
  if (path.isAbsolute(agyBin) && !fs.existsSync(agyBin)) {
    process.stderr.write(`Antigravity CLI not found at: ${agyBin}\n`);
    process.exit(1);
  }

  let prompt = await readStdin();
  if (!prompt) {
    process.stderr.write('No prompt received on stdin.\n');
    process.exit(1);
  }

  let spillFile = null;
  if (prompt.length > 24000) {
    const tmpDir = resolveTmpDir();
    fs.mkdirSync(tmpDir, { recursive: true });
    spillFile = path.join(tmpDir, `agy-diehao-prompt-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(spillFile, prompt, 'utf8');
    prompt = `请先完整读取文件 ${spillFile} 中的全部上下文与指令，然后严格按其中要求执行并直接给出最终回复（不要提及临时文件路径）。`;
  }

  const extra = parseExtraArgs(process.argv.slice(2));
  const hasTimeout = extra.includes('--print-timeout');
  const args = [
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format',
    'text',
    ...(hasTimeout ? [] : ['--print-timeout', '300s']),
    ...extra,
    '-p',
    prompt,
  ];

  const child = spawn(agyBin, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdoutChars = 0;
  let stderrBuf = '';

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stdoutChars += text.length;
    process.stdout.write(text);
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.on('error', (err) => {
    if (spillFile) {
      try { fs.unlinkSync(spillFile); } catch {}
    }
    process.stderr.write(`Failed to launch Antigravity CLI (${agyBin}): ${err.message}\n`);
    process.exit(1);
  });

  child.on('close', (code) => {
    if (spillFile) {
      try { fs.unlinkSync(spillFile); } catch {}
    }
    if (code !== 0) {
      if (stderrBuf.trim()) {
        process.stderr.write(stderrBuf.trim() + '\n');
      } else if (stdoutChars === 0) {
        process.stderr.write(`Antigravity CLI exited abnormally (code=${code})\n`);
      }
      process.exit(code ?? 1);
    }
    process.exit(0);
  });
}

main().catch((err) => {
  process.stderr.write(`Antigravity Diehao wrapper error: ${err?.message || err}\n`);
  process.exit(1);
});
