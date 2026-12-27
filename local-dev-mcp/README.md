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
- `src/tools.js`：提供 33 个受护栏约束的公网开发/编排工具（以及 `/local/mcp` 专属的 `t3_reply_web`）：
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
  - `magpie_list_tools` / `magpie_call_tool`：按需代理本机 Magpie MCP Hub（`http://127.0.0.1:3425/mcp/magpie/hub`），默认放行 `codegraph__*`、`fastctx__*`、`magpie-memory__*`、`magpie-sessions__*`、只读 `dbhub-mysql__*`、`magpie-image__*`、`hz-autojs-device-mcp__*`、`hz-autojs-project-mcp__*`、`EvolTaskTools__*`（全部 40 个 Evol 助手工具：禅道检索/写回、合并证据与阻塞、独立更新连带影响、云控脚本查询与只保存不执行、Wiki 读写、墨刀原型、APP 调试、远程诊断与自动研发流水线控制面）（均套用白名单路径校验与敏感文件排除，单文件 `fastctx__replace` 同样自动建检查点，透传图片返回），仅拦截 `run_code`
  - `list_skills` / `read_skill`：只读查询并加载本机 Magpie 技能路由（`magpie-skills`）中的工作流规范文档
   - `t3_handoff_start` / `t3_thread_list` / `t3_thread_send` / `t3_thread_show`：一键把网页端讨论好的方案交接给本地 T3 Code 桌面端新建线程开跑，并支持查看线程列表、续聊与回看进度
   - `t3_thread_mark_done` / `t3_thread_rename`：将线程标记为「搞定」（T3 官方 `settle`，不是删除/归档，可 `unsettle` 恢复）与通用重命名（任意非空标题，不强制前缀规则）。通过本机运行中的 T3 Code 官方一次性 OAuth `full-access` 流程（`/api/auth/pairing-token` 签发 `FULL-…` 一次性批准码 → `/oauth/mcp/register` → `/oauth/mcp/authorize` → `/oauth/mcp/decision(full-access)` → `/oauth/mcp/token`）取得仅存内存的 MCP token，再经官方 `/mcp` 通道按 `read → action → read` 调用 `t3_thread_update`（`rename`）或 `t3_thread_organize`（`settle`）。临时 CLI session 仅授予 `access:write`、`orchestration:read`、`orchestration:operate`、`settings:write`、`source-control:write` 并默认 `2m` TTL；`finally` 始终调用 `/api/auth/pairing-links/revoke`、`/oauth/mcp/revoke` 与 `t3 auth session revoke --session-id` 清理（失败仅尽力而为）。不直写 `statev2.sqlite`、不降级目标线程运行模式；OAuth token 与配对码不落盘、不输出日志；T3 UI 事件流会实时同步；未新增任何 delete/archive 工具。可通过 `t3ServerOrigin` 配置本机 T3 服务地址（默认 `http://127.0.0.1:3773`）。
   - `orca_status` / `orca_handoff_start` / `orca_session_list` / `orca_session_show` / `orca_session_send`：与 `t3_*` 并行共存的本机 Orca 编排工具（走官方 `orca.exe` CLI 与本地 Named-Pipe Runtime RPC，严禁裸写 `profile-state.db`），支持向中文 Bot、Bot 群聊（如 `Evol 研发团队`）与 Agent Worktree 派发任务、查看会话、追加跟进；带明确 `sourceChatId` / `[cb:<id>]` 绑定的派发在回合完成时经 `src/orca-monitor.js` 按 `(sessionId, turnId)` 与回复指纹去重并复用 `/local/t3-events` SSE 通道推送 `[Orca回调]` 至网页端，首轮 `done` 后默认保留 15 分钟持续观察窗口以自动补推 Bot 派 Worker 后的二轮最终汇报（超时自动释放），缺失或歧义来源严格 fail-closed 拒猜。
   - `restart_local_app`（`src/local-app-restart.js`）：严格白名单化的本机伴随应用重启/热重载工具，仅允许操作预定义目标 `t3-usage-tray`（可选 `replaceFromNew: true` 将 `dist/t3-usage-tray-new.exe` 覆盖为 `dist/t3-usage-tray.exe` 后重启）、`local-dev-mcp`（延迟平滑停止旧进程并经计划任务 `\SelfWork local-dev-mcp` 重启）与 `t3-gemini-bridge-extension`（兼容别名 `reload-extension`，在服务端内部直接推送 Chrome 扩展热重载 SSE 事件并返回 `sseClients` 状态，全程不暴露 `localEventToken`），拒绝任何白名单外的目标、路径或命令参数。
   - `gemini_task_report`（`src/gemini-task-manager.js`）：反向派单（Reverse Dispatch）结构化结单工具。供网页端 Gemini 完成本地反向派发的 `gw_*` 任务后汇报 `completed` / `failed`、摘要与改动文件清单，防重复结单，自动回调唤醒发起方（Orca 原会话 / T3 原线程）并推进队列下一任务。
   - **本地客户端反向派单闭环**（`src/gemini-task-manager.js` + `src/gemini-web-client-mcp.js` + `/local/gemini-tasks*`）：
     - 持久化状态机（`data/gemini-tasks.json`，已被 `.gitignore` 忽略）：`queued` → `dispatched` → `running` → `completed` / `failed` / `timed_out` / `cancelled`；默认并发上限 `maxConcurrent = 1`（最高 2），内置 20 分钟超时看门狗（`geminiTaskTimeoutMs`）自动超时结单并释放槽位。
     - 自动提示词包装：以 `@Local Windows Dev Mcp` 开头注入 `taskId`、`projectPath`、`origin: local_caller`、禁止反向调用 `orca_handoff_start` / `orca_session_send` / `t3_handoff_start` / `t3_thread_send` 的防死循环硬约束，以及强制调用 `gemini_task_report` 的结单规范。
     - 本地回环接口（复用 `localEventToken` 鉴权）：`POST /local/gemini-tasks/dispatch`、`GET /local/gemini-tasks`（支持 `limit` / `status` 断线补拉）、`GET /local/gemini-tasks/:taskId`、`POST /local/gemini-tasks/:taskId/ack`、`POST /local/gemini-tasks/:taskId/fallback-complete`、`POST /local/gemini-tasks/:taskId/cancel`，并通过现有 `/local/t3-events` SSE 通道广播 `event: gemini-task-dispatch`。
     - 独立本地 MCP 入口 `src/gemini-web-client-mcp.js`（stdio，自动读取 `data/config.json` 端口与 `localEventToken`，不硬编码 Token）：注册到本机 Magpie MCP Hub（`gemini-web-bridge`），暴露 `gemini_web_dispatch` / `gemini_web_status` / `gemini_web_wait` / `gemini_web_list` 供 Orca / T3 / Codex 直接调用。
   - **Gemini 网页端 MCP 工具用量统计**（`src/gemini-usage-logger.js` + `POST /local/gemini-active-chat`）：公网 `/mcp` 工具调用入口以非阻塞异步队列方式向 `%APPDATA%\T3UsageTray\gemini-web-mcp-usage.jsonl`（可通过 `GEMINI_WEB_USAGE_FILE` 或 `geminiWebUsageFile` 覆盖）只追加请求/响应字节与中英文粗算 Token（含 `tsMs`、`sessionId`、`title`、`toolName`、`reqBytes`、`respBytes`、`inputEst`、`outputEst`）；未显式带 `sourceChatId` 时自动回退使用扩展轻量同步的最近活跃 `chatId` + `title`，异常静默容错。
  - **T3 任务状态邮件通知**（`src/t3-monitor.js` + `src/mailer.js`）：经 `t3_handoff_start` 或 `t3_thread_send` 触达的 T3 线程，在最新 run 状态变为 `completed` / `waiting` / `failed` 时，通过 QQ SMTP 向 `t3NotifyTo` 发送 `[T3-NOTIFY][<STATUS>][R<轮次>-<HHMMSS>] <线程标题>` 结构化邮件（轮次优先取当前 run 的 ordinal，无 ordinal 时使用自增计数，时间取本地 HHMMSS，确保每轮邮件在 Gmail 中是全新独立会话且不携带 `In-Reply-To`/`References`，并附带唯一 `Message-ID`）；按 `(threadId, runId/ordinal)` 严格去重，只有后续 `t3_thread_send` 开启新一轮后才允许下一封；追踪状态持久化于 `data/t3-notifications.json`。
  - **摘要取数口径**：`summary` 优先只读取当前最新 runId 对应的助手回复，若该轮无匹配消息再回退取全线程按时间最新的 1~2 条助手回复，确保邮件摘要始终呈现本轮最新结果。
  - **T3 状态感知方案**：T3 桌面端状态落盘在 `%USERPROFILE%\.t3\userdata\statev2.sqlite`（最新 run 的 `status` 即线程状态）。服务使用 Node 内置 `node:sqlite` 只读查询，结合 `fs.watch` 监听 `statev2.sqlite*` 文件事件即时触发，并以 `t3PollIntervalMs`（默认 60s）低频兜底防漏；无需高频轮询，也不依赖 WebSocket 临时 ticket。
  - **SMTP 安全**：`smtp.user` / `smtp.password`（QQ 邮箱授权码）仅保存在本地 `data/config.json`（已纳入 `guardrails.js` 保护路径），源码不硬编码、日志与审计不回显授权码。默认 `smtp.qq.com:465` SSL，失败回退 `587` STARTTLS。
  - **Magpie 白名单**：Hub 放行 `codegraph__`、`dbhub-mysql__`、`EvolTaskTools__`（40 个工具）、`fastctx__`、`hz-autojs-device-mcp__`、`hz-autojs-project-mcp__`、`magpie-image__`、`magpie-memory__`、`magpie-sessions__` 共 9 个前缀（当前实测共 86 个放行工具；`local-t3__` 不在白名单中），`run_code__` 保持强制拦截（即使配置进 `magpieAllowedPrefixes` 也会被 `magpie-bridge.js` 拒绝）；`dbhub-mysql__` 在 `magpieDbAllowWrite=false` 下保持单条只读 SQL 校验，`fastctx__replace` 自动建检查点，`magpie_call_tool` 仅允许白名单前缀。
- `src/guardrails.js`：基于 `realpath` 校验路径处于白名单目录内；严格禁止读写敏感文件/目录（`local-dev-mcp/data/`、`local-dev-mcp/logs/`、`local-dev-mcp/src/config.js`、`frpc/frpc.toml`、`auth-state.json`、`orca-runtime.json`、`.env`/`.env.*` 模板除外、`*.key`/`*.pem`/`*.p12`/`*.pfx`），对 `local-dev-mcp/src` 仅开放只读读取并拒绝写入，放行 `t3-gemini-bridge-extension/` 与 `docs/` 的正常读写；拦截高危系统命令、递归删除、外部盘符与环境变量注入，单次输出上限 64 KB、命令默认超时 20 秒（上限 60 秒）。`fastctx__inspect_local_file` 额外只读放行 `%TEMP%/EvolMergeGuard-MCP`（同时匹配短/长真实路径）；该临时目录不放开写入、编辑、替换或命令执行。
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
