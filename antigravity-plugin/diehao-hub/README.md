# diehao-hub (Antigravity Plugin)

Native Antigravity plugin for bidirectional **Antigravity ↔ Diehao (叠号)** collaboration:

- **`diehao-hub-bridge` (MCP)**: Direct stdio MCP access from Antigravity to Diehao local MCP (`127.0.0.1:19732/mcp`) and Local / Tencent / AWS DSH nodes + Butler.
- **`diehao-hub-vault` (MCP)**: Local AES-256-GCM encrypted Secret Vault & zero-plaintext HTTP/Command/Clipboard execution broker (`sec:<alias>`).
- **`scripts/agy-diehao-wrapper.mjs` + `scripts/install-into-diehao.mjs`**: Reverse bridge that registers local **Google Antigravity CLI (`agy`)** as a zero-idle-RAM `Local CLI` member inside Diehao (supports unlimited multi-line stdin prompts, 24 KB temp spill, and mobile-to-PC AgentRelay).
- **`diehao-control` skill & `rules/AGENTS.md`**: Operational playbook and always-on zero-leak security rules.

## Register Antigravity inside Diehao (One Command)

Close Diehao desktop first, then run:

```bash
node scripts/install-into-diehao.mjs --workdir /path/to/workspace
```

Optional flags: `--name "Antigravity（本机）"`, `--model gemini-4-neon-high`.
