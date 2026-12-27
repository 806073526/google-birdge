# `local-dev-mcp/data/` 目录说明

本目录用于存放 `local-dev-mcp` 的**本地配置**与**运行时持久化状态**。除本说明文件和 `config.example.json` 模板外，其余文件均已通过 `.gitignore` 忽略，**不会随 Git 提交**，首次启动服务时会自动创建或按需生成。

---

## 一、配置文件：`config.example.json` → `config.json`

初次部署请先复制模板：

```powershell
Copy-Item .\config.example.json .\config.json
```

`config.json` 中的字段会覆盖 `src/config.js` 里的默认配置；环境变量（如 `MCP_HOST`、`MCP_PORT`、`MCP_PUBLIC_URL`、`MCP_ALLOWED_ROOTS` 等）优先级最高。

### 字段说明

| 字段 | 说明 | 初次配置建议 |
| --- | --- | --- |
| `adminPassword` | Gemini 网页端 OAuth 授权确认页的管理员密码 | 留空 `""` 时首次启动自动生成 20 位随机密码 |
| `staticClientId` | 备用静态 OAuth Client ID | 留空 `""` 时首次启动自动生成 |
| `staticClientSecret` | 备用静态 OAuth Client Secret | 留空 `""` 时首次启动自动生成 |
| `staticRedirectUris` | 静态客户端允许的 OAuth 回调地址白名单 | 把示例域名 `https://mcp.example.com/oauth/callback` 改成你的公网域名 |
| `allowedRoots` | **核心护栏**：允许远程工具读取、搜索、编辑、执行命令的本地代码根目录列表 | 改成你自己的工作目录（如 `D:\work\my-project`），不要包含本仓库目录 |
| `host` / `port` | 本地监听地址与端口（默认 `127.0.0.1:18080`） | 保持仅监听回环地址，由 `frpc` / Nginx 转发 |
| `publicUrl` | 对外公网 HTTPS 地址（末尾不带 `/`），用于 OAuth 元数据发现 | 改为你的公网域名（如 `https://mcp.example.com`） |
| `mcpPath` | Streamable HTTP MCP 入口路径（默认 `/mcp`） | 保持 `/mcp` |
| `maxOutputBytes` | 单次工具/命令返回的最大字节数（默认 `65536`） | 按需调整 |
| `commandTimeoutMs` / `maxCommandTimeoutMs` | 同步命令默认超时（20s）与最大超时（60s） | 按需调整 |
| `accessTokenTtlSeconds` / `refreshTokenTtlSeconds` | OAuth Access Token（1 天）与 Refresh Token（30 天）有效期 | 按需调整 |
| `magpieHubUrl` | 本机 Magpie MCP Hub 地址（可选集成） | 未启用 Magpie 可保留默认 |
| `magpieAllowedPrefixes` | 代理放行的 Magpie 工具前缀白名单（`run_code` 会在代码层强制拦截） | 按需增删 |
| `magpieDbAllowWrite` | 是否允许 `dbhub-mysql__` 执行写操作（默认 `false`，仅放行单条只读查询） | 保持 `false` |
| `magpieSkillsDir` | 本机 Magpie 技能文档目录（供 `list_skills` / `read_skill` 读取） | 替换 `<username>` 为实际用户名，或删除该字段由 `src/config.js` 自动取当前用户目录 |
| `t3ExePath` / `t3EntryScript` / `t3Home` | 本地 T3 Code 桌面端可执行程序、内置服务端入口与 `.t3` 数据目录 | 替换 `<username>` 为实际用户名，或删除这 3 个字段由 `src/config.js` 自动按 `os.homedir()` 解析 |
| `t3ServerOrigin` | 本地 T3 Code 服务 HTTP 地址（默认 `http://127.0.0.1:3773`） | 未修改 T3 端口时保持默认 |
| `t3EmailNotifyEnabled` / `t3NotifyTo` / `t3PollIntervalMs` | T3 任务状态变更邮件通知开关、收件邮箱与 SQLite 兜底轮询间隔（ms） | 不用邮件通知时保持 `false` |
| `smtp` | 发送邮件通知的 SMTP 配置（`host`/`port`/`secure`/`user`/`password`/`from`/`fromName`） | 需要邮件通知时填写账号与邮箱授权码 |
| `localEventToken` | 本机 SSE 回调与反向派单接口鉴权 Token（供浏览器扩展 `t3-gemini-bridge-extension` 与 `gemini-web-client-mcp.js` 使用） | 留空 `""` 时首次启动自动生成；填进扩展弹窗即可 |
| `geminiTaskMaxConcurrent` / `geminiTaskTimeoutMs` / `geminiTaskWatchdogIntervalMs` / `geminiTaskMentionName` | 反向派单并发上限（默认 `1`，最高 `2`）、超时看门狗时长（默认 20 分钟 `1200000` ms）、巡检间隔与 `@` 提及工具名 | 按需调整，建议保持并发 `1` |

---

## 二、未提交的运行时文件（均被 `.gitignore` 忽略）

以下文件/目录在仓库中没有模板，属于运行期本地状态，服务启动或运行过程中会自动创建：

- **`oauth-store.json`**：OAuth 动态注册客户端（DCR）、已签发的 Access Token 与 Refresh Token 本地持久化存储。**含敏感令牌，禁止提交。**
- **`t3-mcp-runs.json`**：通过 MCP 工具（`t3_handoff_start` / `t3_thread_send`）发起或追踪的 T3 线程运行记录，用于区分 MCP 触发轮次与桌面端手动操作。
- **`t3-notifications.json`**：T3 状态监控器的追踪与通知去重状态（记录已发送回调/邮件的 `(threadId, runId/ordinal)`）。
- **`t3-events.json`**：本地 SSE 推送事件缓存，供浏览器扩展断线重连后补发最近状态事件。
- **`orca-notifications.json` / `orca-events.json`**：Orca 任务监控器的追踪去重状态与本地 SSE 推送事件缓存。
- **`gemini-tasks.json`**：反向派单（Reverse Dispatch）任务队列与执行状态持久化文件（由 `src/gemini-task-manager.js` 维护）。**含任务提示词与本地路径上下文，禁止提交。**
- **`checkpoints/`**：`write_file` / `edit_file` / `fastctx__replace` 修改白名单代码文件前自动保存的 `.bak` 回滚快照及 `index.json` 索引。**含用户工作区代码快照，禁止提交。**
