# Local Dev MCP (`local-dev-mcp`) 使用与运维说明

本地 Windows 原生代码开发用 MCP Server（Streamable HTTP + OAuth 2.1），通过本地 `frpc`（v0.65.0）穿透至公网 `https://mcp.example.com/mcp`，供网页端 Gemini 自定义连接器（Custom Connectors）远程调用。

---

## 一、Gemini 网页端绑定信息

- **MCP Server URL**：`https://mcp.example.com/mcp`（按 `publicUrl` 配置）
- **管理员授权密码**：见本机 `data/config.json` 的 `adminPassword`（首次启动若留空会自动生成）
- **备用静态 Client ID**：见本机 `data/config.json` 的 `staticClientId`
- **备用静态 Client Secret**：见本机 `data/config.json` 的 `staticClientSecret`
- **生效的白名单目录**：以本机 `data/config.json`（或 `src/config.js`）中的 `allowedRoots` 配置为准

> 首次使用请先复制 `src/config.example.js` 为 `src/config.js`（以及 `data/config.example.json` 为 `data/config.json`），两个本地配置文件均已被 `.gitignore` 忽略、不共享；如需调整公共配置结构或默认值说明，请修改模板文件。修改密码、静态客户端凭据或白名单目录，可直接编辑 `local-dev-mcp/data/config.json` 并重启服务生效。

---

## 二、目录结构与核心组件

### 1. 本地 MCP Server（`local-dev-mcp/`）

- `src/server.js`：Express + `@modelcontextprotocol/sdk`（1.32.2）Streamable HTTP 服务，仅监听 `127.0.0.1:18080`。
- `src/oauth-provider.js`：OAuth 2.1 授权提供者（未鉴权返回 `401` + `WWW-Authenticate`、`/.well-known/*` 元数据、PKCE `S256`、DCR `/register`、备用静态 Client、管理员密码登录确认页 `/authorize` + `/oauth/confirm`、`/token`、`/revoke`）。
- `src/tools.js`：提供 23 个受护栏约束的开发工具：
  - `list_roots`：查看白名单根目录及一级子目录
  - `list_directory`：目录浏览（深度 1–3）
  - `find_files`：按文件名/通配符查找文件
  - `search_code`：代码文本/正则检索（自动跳过 `.git`、`node_modules`、`dist`、`build`、`target`、`__pycache__`、`.venv` 等目录及二进制文件）
  - `read_file`：按行读取文本文件
  - `write_file` / `edit_file`：创建/覆写或精确编辑文件（写前自动生成检查点快照）
  - `list_checkpoints` / `rollback_checkpoint`：查看历史修改快照并一键回滚（支持回滚新建文件）
  - `git_info`：只读 Git 查询（`status` / `log` / `diff` / `branch` / `show` / `remote`）
  - `run_command`：白名单目录内受限单行命令执行（同步，上限 60 秒）
  - `start_job` / `get_job` / `list_jobs` / `stop_job`：异步后台命令任务（默认 300 秒、上限 900 秒，避免网页端 60 秒 RPC 超时）
  - `magpie_list_tools` / `magpie_call_tool`：按需代理本机 Magpie MCP Hub（`http://127.0.0.1:3425/mcp/magpie/hub`），默认放行 `codegraph__*`、`fastctx__*`、`magpie-memory__*`、`magpie-sessions__*`、只读 `dbhub-mysql__*`、`magpie-image__*`、`hz-autojs-device-mcp__*`、`hz-autojs-project-mcp__*`、只读 `EvolTaskTools__*`（禅道任务/BUG 检索、详情、历史备注、正文检索、合并证据与发布预检、附件读取）（均套用白名单路径校验与敏感文件排除，单文件 `fastctx__replace` 同样自动建检查点，透传图片返回），仅拦截 `run_code`
  - `list_skills` / `read_skill`：只读查询并加载本机 Magpie 技能路由（`magpie-skills`）中的工作流规范文档
   - `t3_handoff_start` / `t3_thread_list` / `t3_thread_send` / `t3_thread_show`：一键把网页端讨论好的方案交接给本地 T3 Code 桌面端新建线程开跑，并支持查看线程列表、续聊与回看进度
   - `t3_thread_mark_done` / `t3_thread_rename`：将线程标记为「搞定」（T3 官方 `settle`，不是删除/归档，可 `unsettle` 恢复）与通用重命名（任意非空标题，不强制前缀规则）。通过本机运行中的 T3 Code 官方一次性 OAuth `full-access` 流程（`/api/auth/pairing-token` 签发 `FULL-…` 一次性批准码 → `/oauth/mcp/register` → `/oauth/mcp/authorize` → `/oauth/mcp/decision(full-access)` → `/oauth/mcp/token`）取得仅存内存的 MCP token，再经官方 `/mcp` 通道按 `read → action → read` 调用 `t3_thread_update`（`rename`）或 `t3_thread_organize`（`settle`）。临时 CLI session 仅授予 `access:write`、`orchestration:read`、`orchestration:operate`、`settings:write`、`source-control:write` 并默认 `2m` TTL；`finally` 始终调用 `/api/auth/pairing-links/revoke`、`/oauth/mcp/revoke` 与 `t3 auth session revoke --session-id` 清理（失败仅尽力而为）。不直写 `statev2.sqlite`、不降级目标线程运行模式；OAuth token 与配对码不落盘、不输出日志；T3 UI 事件流会实时同步；未新增任何 delete/archive 工具。可通过 `t3ServerOrigin` 配置本机 T3 服务地址（默认 `http://127.0.0.1:3773`）。
  - **T3 任务状态邮件通知**（`src/t3-monitor.js` + `src/mailer.js`）：经 `t3_handoff_start` 或 `t3_thread_send` 触达的 T3 线程，在最新 run 状态变为 `completed` / `waiting` / `failed` 时，通过 QQ SMTP 向 `t3NotifyTo` 发送 `[T3-NOTIFY][<STATUS>][R<轮次>-<HHMMSS>] <线程标题>` 结构化邮件（轮次优先取当前 run 的 ordinal，无 ordinal 时使用自增计数，时间取本地 HHMMSS，确保每轮邮件在 Gmail 中是全新独立会话且不携带 `In-Reply-To`/`References`，并附带唯一 `Message-ID`）；按 `(threadId, runId/ordinal)` 严格去重，只有后续 `t3_thread_send` 开启新一轮后才允许下一封；追踪状态持久化于 `data/t3-notifications.json`。
  - **摘要取数口径**：`summary` 优先只读取当前最新 runId 对应的助手回复，若该轮无匹配消息再回退取全线程按时间最新的 1~2 条助手回复，确保邮件摘要始终呈现本轮最新结果。
  - **T3 状态感知方案**：T3 桌面端状态落盘在 `%USERPROFILE%\.t3\userdata\statev2.sqlite`（最新 run 的 `status` 即线程状态）。服务使用 Node 内置 `node:sqlite` 只读查询，结合 `fs.watch` 监听 `statev2.sqlite*` 文件事件即时触发，并以 `t3PollIntervalMs`（默认 60s）低频兜底防漏；无需高频轮询，也不依赖 WebSocket 临时 ticket。
  - **SMTP 安全**：`smtp.user` / `smtp.password`（QQ 邮箱授权码）仅保存在本地 `data/config.json`（已纳入 `guardrails.js` 保护路径），源码不硬编码、日志与审计不回显授权码。默认 `smtp.qq.com:465` SSL，失败回退 `587` STARTTLS。
  - **Magpie 白名单**：Hub 已注册 `codegraph__`、`dbhub-mysql__`、`EvolTaskTools__`、`fastctx__`、`hz-autojs-device-mcp__`、`hz-autojs-project-mcp__`、`magpie-image__`、`magpie-memory__`、`magpie-sessions__` 共 9 个前缀、74 个工具（均已在 `magpieAllowedPrefixes` 中放行）及 `run_code__`（保持拦截，即使配置进 `magpieAllowedPrefixes` 也会被 `magpie-bridge.js` 强制拒绝）；`dbhub-mysql__` 在 `magpieDbAllowWrite=false` 下保持单条只读 SQL 校验，`fastctx__replace` 自动建检查点，`magpie_call_tool` 仅允许白名单前缀。
- `src/guardrails.js`：基于 `realpath` 校验路径处于白名单目录内，自动禁止读取仓库根目录、`local-dev-mcp/`、`data/`、`auth-state.json` 及 `.env`/`.env.*`（模板文件除外），拦截高危系统命令、递归删除、外部盘符与环境变量注入，单次输出上限 64 KB、命令默认超时 20 秒（上限 60 秒）。`fastctx__inspect_local_file` 额外只读放行 `%TEMP%/EvolMergeGuard-MCP`（同时匹配短/长真实路径）；该临时目录不放开写入、编辑、替换或命令执行。
- `src/audit.js`：记录 OAuth 事件与工具调用审计日志至 `logs/audit-YYYY-MM-DD.jsonl`。
- `src/config.example.js` / `src/config.js`：配置加载器模板与本机配置模块（`src/config.js` 已被 Git 忽略，拉取代码后由 `config.example.js` 复制并按本机修改）。
- `data/config.example.json` / `data/config.json`：服务配置模板与本机凭据配置（`data/config.json` 已被 Git 忽略）。
- `data/oauth-store.json`：动态注册客户端与 Access/Refresh Token 本地持久化文件。
- `start-local-dev-mcp.vbs`：Windows 计划任务隐藏窗口启动脚本。

### 2. 本地 `frpc` 穿透（`frpc/`）

- `frpc.exe`（v0.65.0）
- `frpc.toml`：参考 `frpc.toml.example` 创建，连接 `<your-frps-ip>:7000`（`token` 鉴权、`loginFailExit = false`、心跳 `30s`/`90s`），将 `127.0.0.1:18080` 映射至 `remotePort = 18080`。
- `start-frpc.vbs`：Windows 计划任务隐藏窗口启动脚本。

---

## 三、本机代理 / TUN 分流提醒

本机运行了 `v2rayN`（系统代理 `127.0.0.1:10808`）与 `sing-box`（`singbox_tun` TUN 网卡）。请在 `v2rayN` / `sing-box` 分流规则中添加直连规则，避免 `frpc` 长连接经过代理：

- **进程直连**：`<repo-root>\frpc\frpc.exe` -> `Direct`
- **或目标 IP 直连**：`<your-frps-ip>/32` -> `Direct`

---

## 四、公网端到端自检与 Nginx 配置补充

### 1. 已验证项

- `POST https://mcp.example.com/mcp`（无 Token）：返回 `401 Unauthorized` 及 `WWW-Authenticate` 头（含 `resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`）。
- 公网 OAuth 2.1 + PKCE + MCP 全链路：`/register`（201）→ `/authorize`（200）→ `/oauth/confirm`（302 `code`）→ `/token`（200 `access_token`）→ `/mcp`（`initialize` → `notifications/initialized` → `tools/list` → `tools/call` + 越权拦截）→ `/revoke`（200）。
- 本地 `http://127.0.0.1:18080/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server` 均返回 `200 OK` JSON。

### 2. 服务端 Nginx 需放行 `/.well-known/oauth-*`

当前公网访问 `https://mcp.example.com/.well-known/*` 会被服务端 Nginx 直接拦截并返回 `404 Not Found`（未到达 `127.0.0.1:18080`）。请在服务端 Nginx 配置中，于拦截点文件的规则（如 `location ~ /\.`）之前增加：

```nginx
location ^~ /.well-known/oauth- {
    proxy_pass http://127.0.0.1:18080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

重载 Nginx 后，确认以下命令返回 `200` JSON 即可在 Gemini 网页端正常自动发现与绑定：

```powershell
curl.exe -i https://mcp.example.com/.well-known/oauth-protected-resource
curl.exe -i https://mcp.example.com/.well-known/oauth-authorization-server
```

---

## 五、日常启停与查看日志命令（PowerShell）

如已参照仓库根目录 `README.md` 注册计划任务（如 `LocalDevMCP frpc` / `LocalDevMCP server`），也可在仓库根目录直接查看日志与自检：

```powershell
# 查看计划任务状态（按你注册的任务名调整）
Get-ScheduledTask -TaskName '*frpc*','*local-dev-mcp*','*LocalDevMCP*' -ErrorAction SilentlyContinue | Format-Table TaskName,State

# 手动停止进程
Get-Process frpc -ErrorAction SilentlyContinue | Stop-Process -Force
Get-NetTCPConnection -LocalPort 18080 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }

# 本地健康检查
curl.exe -s http://127.0.0.1:18080/healthz

# 查看实时日志 / 审计日志（在仓库根目录执行）
Get-Content '.\frpc\logs\frpc.log' -Tail 30 -Wait
Get-Content '.\local-dev-mcp\logs\server.log' -Tail 30 -Wait
Get-Content '.\local-dev-mcp\logs\audit-*.jsonl' -Tail 30
```
