---
name: diehao-control
description: Operate Diehao (multi-agent-account-manager), dispatch tasks to local/remote DSH nodes and Butler, deliver local files, and run zero-plaintext secret injection / batch extraction via diehao-vault-mcp.
---

# Diehao & DSH Control + Zero-Plaintext Vault Guide

This plugin connects Antigravity to two zero-dependency Node.js MCP servers:

1. **`diehao-hub-bridge`**: Connects to Diehao Local MCP (`127.0.0.1:19732/mcp`) and any configured local/remote `dsh-diehao-bridge` nodes.
2. **`diehao-hub-vault`**: Local AES-256-GCM secret vault (`sec:<alias>` handles) with in-memory injection, automatic response scrubbing, batch config extraction, and one-click catalog sync to Diehao Notes.

## Common Workflows
- **Health & accounts**: `dsh_health`, `diehao_mcp_call(tool_name="diehao_list_accounts")`, `diehao_list_groups`.
- **Proxy troubleshooting**: `diehao_list_proxies` -> `diehao_test_proxy_pool` -> `diehao_set_account_proxy`.
- **Silent file delivery**: `diehao_mcp_call(tool_name="diehao_send_file", arguments={"file_paths": ["/path/to/file"], "group_name": "..."})`.
- **Zero-plaintext secrets**:
  1. Batch extract from local `.env` / JSON / YAML files: `vault_batch_extract_files(paths=[...], sync_to_diehao_note=true)`
  2. Sync catalog to Diehao pinned note: `vault_sync_catalog_to_diehao_note()`
  3. Run API calls without exposing keys: `vault_http_request` (`{{sec:<alias>.<field>}}`, optional `capture_as` + `capture_json_path`)
  4. Run scripts without exposing keys: `vault_run_command` (`env_refs`)
