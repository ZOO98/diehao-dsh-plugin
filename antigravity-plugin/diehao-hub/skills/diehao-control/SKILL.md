---
name: diehao-control
description: Operate Diehao (叠号), dispatch tasks to Local/Tencent/AWS DSH nodes and Butler, and run zero-plaintext secret injection / API calls via diehao-vault so Muse never needs raw keys. Use whenever the user asks to control Diehao, switch proxies, check Muse quotas, dispatch to DSH (熙熙/小猿/圆圆), or inject/capture API keys securely.
---

# 叠号（Diehao）& DSH 协同与零明文密钥闭环操作指南

本插件为 Antigravity 提供两套原生 MCP 服务，无需任何模拟点击或手动贴明文密钥：

1. **`diehao-hub-bridge`**：直连本机叠号 MCP（`127.0.0.1:19732/mcp`）以及本机 / 腾讯云（熙熙） / AWS（小猿）DSH 与管家。
2. **`diehao-hub-vault`**：本机 AES-256-GCM 加密密钥库与零明文执行代理（`sec:<alias>` 句柄机制）。

## 1. 常用叠号接管工作流（查 → 改 → 验）

- **查健康与全局状态**：先调用 `dsh_health`，一次确认三端 DSH 与叠号 MCP 在线情况。
- **查叠号账号与群聊**：调用 `diehao_mcp_call(tool_name="diehao_list_accounts")`、`diehao_mcp_call(tool_name="diehao_list_groups")`。
- **排查卡住成员并换代理（新版本 MCP 就绪后）**：
  1. `diehao_mcp_call(tool_name="diehao_get_group_messages", arguments={"group_name": "..."})` 查看具体报错；
  2. `diehao_mcp_call(tool_name="diehao_test_proxy_pool", arguments={"provider_id": "muse"})` 找出延迟最低的可用节点；
  3. `diehao_mcp_call(tool_name="diehao_set_account_proxy", arguments={"alias": "源老六", "proxy_pool_id": "...", "proxy_pool_node_id": "..."})`；
  4. `diehao_mcp_call(tool_name="diehao_ask_account", arguments={"alias": "源老六", "prompt": "只回复 OK"})` 复测确认恢复。
- **跨节点派活**：调用 `dsh_ask(node="local"|"tencent"|"aws"|"butler", prompt="...")`：
  - `tencent`（熙熙）：三反代（AGY / WB / 码道云）只读巡检与更新研判（严禁自动更新）。
  - `aws`（小猿）：6 台服务器全量巡检（`fleet_patrol.sh`）、海外网络与硬核运维。
  - `local`（本机 DSH / 圆圆）：Windows 本机开发、文件处理与叠号 MCP 接管。
- **本机文件发送**：
  - 静默投递本机文件到群聊（不触发群聊死循环，且 ≤14MB 自动加密同步到手机端）或直接上传给指定 Muse 账号分析：调用 `diehao_mcp_call(tool_name="diehao_send_file", arguments={"file_paths": ["D:\\..."], "group_name": "..."})`；
  - DSH 在当前回复中直接交文件：在回复正文附带 `[文件名](<D:\绝对路径>)`，叠号会自动打包成可下载卡片并同步手机。

## 2. 零明文密钥闭环（顺应 Muse 机制，彻底告别贴密钥）

Muse 不保管明文密钥是平台安全机制。遵循「**句柄分离 + 本地注入执行**」闭环：

1. **只存一次 / 批量提取**：新密钥优先通过 `vault_batch_extract_files` 批量扫描本机 `.env` / `.json` / `.yaml` / `.toml` 配置文件提取入库（支持 `dry_run` 预览与 `sync_to_diehao_note: true` 一键同步笔记），单文件可用 `vault_import_json_file`，或在调注册/发卡接口时使用 `vault_http_request(..., capture_as="new_key", capture_json_path="data.api_key")` **直接自动落库**；
2. **一键同步句柄目录到叠号笔记**：直接调用 `vault_sync_catalog_to_diehao_note()` 自动生成零明文句柄清单并创建/更新叠号置顶笔记（若叠号桌面端未开则自动返回 Markdown 文本）；
3. **代替 Muse 零明文执行**：
   - 调外部 API：使用 `vault_http_request`，在 URL / Header / Body 里写 `{{sec:<alias>}}` 或 `{{sec:<alias>.<field>}}`，响应自动脱敏；
   - 跑本地脚本：使用 `vault_run_command` 配合 `env_refs` 注入子进程环境变量，stdout/stderr 自动脱敏；
   - 网页注册/登录填表：使用 `vault_fill_clipboard(ref="sec:...", ttl_secs=20)` 静默写入剪贴板并自动清空，聊天全程零明文。

## 3. 将本机 Antigravity 作为成员接入叠号（反向桥接）

本插件自带 `scripts/agy-diehao-wrapper.mjs`（零常驻内存 `Local CLI` 桥接，通过 `stdin` 无损传递多行上下文，超 24 KB 自动落盘中转）与一键注册脚本 `scripts/install-into-diehao.mjs`：
- 关闭叠号桌面端后执行：`node scripts/install-into-diehao.mjs --workdir <工作区路径>`，重启叠号即可在「内置大脑 · API / CLI」中直接单聊或拉群 `@Antigravity（本机）`（支持手机端经由自建实时同步转发到本机执行）。
- 如需切换模型，在叠号成员参数末尾追加 `--model <model-id>`（如 `--model gemini-4-neon-high` 或 `--model gemini-helium-medium`）。
