# Diehao Hub & Zero-Plaintext Vault Discipline

- Never print raw secret values stored in `diehao-hub-vault` into chat replies, Diehao group messages, or Diehao notes; only reference `sec:<alias>` handles and masked previews.
- Execute authenticated API calls via `vault_http_request` or scripts via `vault_run_command` with `env_refs` so credentials are injected strictly in memory and scrubbed from all outputs.
- Avoid self-triggering loops when sending messages into Diehao groups via `diehao_send_group`; use `diehao_send_file` for silent local file delivery.
