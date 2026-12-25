# diehao-dsh-plugin

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

[叠号（multi-agent-account-manager）](https://github.com/ZOO98/multi-agent-account-manager) 生态配套插件集：**DSH 原生桥接插件（支持按需弹性唤醒）** + **零明文密钥保险箱 MCP** + **Antigravity 原生插件版**。

> **⚠️ 个人使用声明**：本仓库为 ZOO98 个人日常使用与自维护配套插件，**可能包含实验性功能或测试内容**。
>
> **关联仓库**
> - 主软件公开仓库：[ZOO98/multi-agent-account-manager](https://github.com/ZOO98/multi-agent-account-manager)（完整增强版：内置零 DSH 隐式密钥通道、Muse 协议同步网页主会话、空闲内存深度回收、30 并发指挥官 + 90s 掉队看门狗、21 个控制面与文件发送 MCP、代理池首字节假死秒切、Windows + Android 自动更新）
> - 上游原仓库：[ldjx7/multi-agent-account-manager](https://github.com/ldjx7/multi-agent-account-manager)

---

## 包含组件

### 1. `dsh-diehao-bridge/` — DSH 原生 HTTP+SSE 桥接插件（零外部依赖）
替代不稳定的 `ssh + dsh --profile headless` CLI 调用方式，直接作为 Cordis 插件内嵌进 DeepSeek Harness（DSH >= 0.3.0-rc.4）：
- 暴露标准 OpenAI 兼容接口（`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/sessions/reset`）；
- **按需弹性加载（`lazy-bridge-proxy.mjs`）**：平时仅常驻超轻量代理监听端口，收到真实请求时自动唤醒 DSH 后端，空闲超过设定时间（默认 300s）自动休眠释放约 250~300MB 内存；
- **作用域隔离自动放行**：仅对 `diehao-bridge:*` 桥接会话自动放行工具审批，避开 DSH `approval: never` 的 fail-closed 拒答陷阱，不影响正常 Web/Desktop DSH 会话；
- **防抗拒 / 防死循环 / 文件投递提示词工程**：内置 [prompts.js](./dsh-diehao-bridge/prompts.js) 与可热加载的管家提示词代理（`butler:<model>`）。

### 2. `diehao-vault-mcp/` — 零明文密钥保险箱 & 执行代理（纯 Node.js Stdio MCP）
顺应 Muse 等助手不保管明文凭据的安全机制，基于 **Tokenized Secret Broker** 架构实现句柄与明文分离：
- **AES-256-GCM 本地加密**：对外永远只暴露 `sec:<alias>` 句柄与掩码预览；
- **`vault_http_request`**：内存展开 `{{sec:<alias>.<field>}}` 发起请求，自动脱敏响应，支持 `capture_as` + `capture_json_path` 注册新 Key 自动拦截入库；
- **`vault_run_command`**：通过 `env_refs` 仅在子进程环境变量注入密钥，自动脱敏 stdout/stderr；
- **`vault_batch_extract_files`**：一键批量扫描本地 `.env` / `.json` / `.yaml` / `.toml` 配置文件提取密钥入库（支持 `dry_run` 预览）；
- **`vault_sync_catalog_to_diehao_note`**：一键将所有密钥句柄整理为零明文 Markdown 目录并同步到叠号置顶笔记，供 Muse 与群聊全员共享查阅；
- **`vault_fill_clipboard`**：网页手动登录辅助，写入剪贴板并倒计时自动清空。

### 3. `antigravity-plugin/diehao-hub/` — Antigravity 原生插件版（双向协同）
面向 [Google Antigravity](https://antigravity.google) 的一键式插件包，实现 **Antigravity ↔ 叠号双向打通**：
- `diehao-hub-bridge` MCP：从 Antigravity 直连叠号本地 MCP（动态读取本地 `accounts.db` 令牌，无需硬编码）及全部本地/远端 DSH 节点；
- `diehao-hub-vault` MCP：与本机 DSH 共享同一套本地加密密钥库；
- **`scripts/agy-diehao-wrapper.mjs` + `scripts/install-into-diehao.mjs`**：反向把本机 **Antigravity CLI（`agy`）** 作为零常驻内存的 `Local CLI` 成员一键注册进叠号（`stdin` 无损多行传参、超 24 KB 自动落盘中转、支持手机端跨设备转发执行）；
- 内置 `diehao-control` Skill 与零明文安全规则 `AGENTS.md`。

---

## 快速开始

### 安装 DSH 桥接插件
```bash
node dsh-diehao-bridge/install.mjs --profile web --node-id local --node-name "Local DSH" --cwd /path/to/workspace --port 18790
```

### 按需弹性启动（Scale-to-Zero，省内存推荐）
```bash
DSH_LAZY_PORT=18790 \
DSH_LAZY_BACKEND_PORT=18792 \
DSH_LAZY_WEB_PORT=18793 \
DSH_LAZY_IDLE_SECS=300 \
DSH_LAZY_DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js \
node dsh-diehao-bridge/lazy-bridge-proxy.mjs
```

### 安装 Antigravity 插件版（双向协同）
1. 将 `antigravity-plugin/diehao-hub/` 复制到 `~/.gemini/config/plugins/diehao-hub/`；
2. 将 `mcp_config.example.json` 重命名为 `mcp_config.json`，填入本仓库 `diehao-vault-mcp/` 的绝对路径；
3. 在叠号桌面端「内置大脑 → MCP 扩展」中开启「本地 MCP 服务」即可让 Antigravity 操控叠号；
4. （可选反向接入）关闭叠号后运行 `node ~/.gemini/config/plugins/diehao-hub/scripts/install-into-diehao.mjs --workdir /path/to/workspace`，重启叠号即可在叠号里单聊或群聊 `@Antigravity（本机）`。

---

## License
本仓库采用正版 [MIT + No Capture License (MITNC-1.1)](https://github.com/the-shop/mitnc)（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`，原 MIT + No Claude 协议正式升级版）—— 详见 [LICENSE](./LICENSE)。
