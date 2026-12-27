# Google Bridge — 网页版 Gemini 远程连接本地开发工具

> 本仓库用于让 **网页版 Gemini（Custom Connectors / 自定义 MCP）** 通过 OAuth 2.1 + Streamable HTTP 安全地远程读取、搜索和协助开发本机代码，并配合浏览器扩展实现 **双向协同闭环**：
> - **正向派单**：网页端 Gemini 远程调用本机工具、并将重型任务交接给本地 T3 Code / Orca 执行，完成后自动回调原 Gemini 对话；
> - **反向派单（Reverse Dispatch）**：本地 Orca / T3 Code / Codex 通过 Magpie MCP Hub（`gemini-web-bridge`）向网页端 Gemini 派发任务，借助云端算力调用本地 MCP 干活，干完后由 `gemini_task_report`（或扩展 DOM 兜底）自动回传结果并唤醒本地原会话。
>
> **部署目录建议：**
> 建议将本仓库克隆到独立目录（例如 `D:\tools\google-bridge` 或 `E:\Program\google`）。`guardrails.js` 会严格保护敏感凭据与运行时目录（`local-dev-mcp/data/`、`local-dev-mcp/logs/`、`local-dev-mcp/src/config.js`、`frpc/frpc.toml`、`.env`、`*.key`/`*.pem` 等），对 `local-dev-mcp/src` 仅开放只读读取并禁止写入，同时放行 `t3-gemini-bridge-extension/` 与 `docs/` 的正常读写。

---

## 一、目录结构

```text
<repo-root>/
├── README.md                              # 本说明文档（总览、初始化指南与效果演示）
├── .gitignore                             # 已忽略日志、本地配置（frpc.toml / src/config.js / data/config.json）与运行时状态
├── docs/images/                           # 使用流程与界面截图（README 引用）
├── frpc/                                  # 内网穿透客户端（frp 0.65.0）
│   ├── frpc.exe                           # Windows frpc 可执行程序
│   ├── LICENSE                            # frp 开源协议
│   ├── frpc.toml.example                  # frpc 配置模板（复制为 frpc.toml 使用）
│   └── start-frpc.vbs                     # 后台静默启动脚本（自动定位当前目录，无黑框）
├── local-dev-mcp/                         # 本地开发 MCP Server（Node.js + OAuth 2.1 + Streamable HTTP）
│   ├── README.md                          # MCP Server 详细功能、接口与运维文档
│   ├── package.json                       # 依赖清单与启动脚本
│   ├── start-local-dev-mcp.vbs            # 后台静默启动脚本（自动定位当前目录，无黑框）
│   ├── src/
│   │   ├── config.example.js              # 配置加载器与默认值模板（复制为 src/config.js 使用）
│   │   ├── gemini-task-manager.js         # 反向派单任务状态机、并发排队、防循环包装、超时看门狗与 Orca/T3 回调唤醒
│   │   ├── gemini-web-client-mcp.js       # 供本地 Orca/T3/Codex 接入 Magpie MCP Hub 的 stdio MCP 入口（4 个工具）
│   │   └── ...                            # server.js / oauth-provider.js / tools.js / guardrails.js / checkpoints.js 等
│   └── data/
│       ├── README.md                      # data 目录与未提交运行时文件（oauth-store/t3-*/orca-*/gemini-tasks/checkpoints）说明
│       └── config.example.json            # 运行时配置模板（复制为 config.json 使用）
└── t3-gemini-bridge-extension/            # Chrome/Edge 扩展：双向 SSE 桥接（正向 T3/Orca 回调 + 反向派单 Worker 标签页管理与 DOM 兜底）
```

---

## 二、环境要求

- **操作系统**：Windows（`local-dev-mcp` 核心代码为跨平台 Node.js；`.vbs` 启停脚本与 T3 Code 桌面端路径针对 Windows）。
- **Node.js**：**v22.5+**（推荐使用 v24 LTS；`t3-monitor.js` 使用内置 `node:sqlite` 模块）。
- **公网出口（供 Gemini 网页端访问）**：一台可运行 `frps` 的公网服务器 + Nginx（提供 HTTPS 与反向代理）。

---

## 三、从零初始化步骤（PowerShell）

假设你已将仓库克隆到 `<repo-root>` 并进入该目录：

### 1. 安装依赖

```powershell
cd local-dev-mcp
npm install
cd ..
```

### 2. 复制并修改本地配置（均已被 `.gitignore` 忽略）

```powershell
# 1) MCP 服务端代码级默认配置（也可让 AI 结合你的本机路径帮你修改 src/config.js）
Copy-Item .\local-dev-mcp\src\config.example.js .\local-dev-mcp\src\config.js

# 2) MCP 服务运行时配置与凭据
Copy-Item .\local-dev-mcp\data\config.example.json .\local-dev-mcp\data\config.json

# 3) frpc 内网穿透配置
Copy-Item .\frpc\frpc.toml.example .\frpc\frpc.toml
```

请按本机实际情况修改上面复制出的 3 个本地文件：

1. **`local-dev-mcp/src/config.js`**（模板说明见 `src/config.example.js`，后续如需向仓库贡献配置项说明请只改模板）：
   - `allowedRoots`：改为允许 Gemini 访问的本地代码根目录（如 `['D:\\work']`）。
   - `publicUrl` / `staticRedirectUris`：改为你的公网 HTTPS 域名（如 `https://mcp.example.com`）。
   - 如使用 T3 Code 或 Magpie，确认 `t3ExePath`、`t3EntryScript`、`t3Home`、`magpieSkillsDir` 与本机实际路径一致。
2. **`local-dev-mcp/data/config.json`**（优先级高于 `src/config.js` 的 `defaults`，完整字段及未提交的运行时状态文件说明见 [local-dev-mcp/data/README.md](local-dev-mcp/data/README.md)）：
   - `allowedRoots`、`publicUrl`、`staticRedirectUris`：同上，填写你的实际目录与公网域名。
   - `adminPassword`、`staticClientId`、`staticClientSecret`、`localEventToken`：**保持 `""` 留空即可**，首次启动服务时会自动生成高强度随机值并回写到 `data/config.json`。
   - 如需 T3 任务状态邮件通知，开启 `t3EmailNotifyEnabled: true` 并填写 `t3NotifyTo` 与 `smtp`。
3. **`frpc/frpc.toml`**：
   - 填写你的公网服务器地址 `serverAddr`、`serverPort` 与 `auth.token`。

### 3. 启动服务并验证本机健康检查

```powershell
# 前台测试启动 local-dev-mcp（首次启动会自动补全 data/config.json 中的随机密码与 Token）
cd local-dev-mcp
npm start
```

另开终端验证健康检查：

```powershell
curl.exe -s http://127.0.0.1:18080/healthz
```

确认正常后可 `Ctrl+C` 停止前台进程，改用后台静默脚本启动（均自动识别脚本所在目录，无需修改路径）：

```powershell
# 启动 local-dev-mcp 与 frpc（无黑框后台运行）
wscript.exe .\local-dev-mcp\start-local-dev-mcp.vbs
wscript.exe .\frpc\start-frpc.vbs
```

> 若 `node` 不在系统 PATH 中，可在环境变量设置 `NODE_EXE` 指向你的 `node.exe` 完整路径，或直接编辑本地 `local-dev-mcp\start-local-dev-mcp.vbs`。

### 4. 配置公网 Nginx 与 Gemini 网页端绑定

1. 在公网服务器 Nginx 上将 `https://<你的域名>` 反代到 `frps` 暴露的 `127.0.0.1:18080`，并在拦截点文件规则（如 `location ~ /\.`）之前放行 OAuth 元数据端点（详见 [local-dev-mcp/README.md](local-dev-mcp/README.md) 第四节）：

```nginx
location ^~ /.well-known/oauth- {
    proxy_pass http://127.0.0.1:18080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

2. 查看自动生成的 `local-dev-mcp/data/config.json`，获取绑定信息并在 Gemini 网页端（Custom Connectors）中添加：
   - **MCP Server URL**：`https://<你的域名>/mcp`
   - **管理员授权密码**：`data/config.json` 中的 `adminPassword`
   - **备用静态 Client ID / Secret**：`data/config.json` 中的 `staticClientId` / `staticClientSecret`
   - **OAuth 端点（一般自动发现，无需手动填写）**：`/authorize`、`/token`、`/register`（Scope: `mcp:tools`）

### 5. （可选）安装浏览器扩展 `t3-gemini-bridge-extension`

如果你同时使用本机 T3 Code 并希望任务完成后自动将回调消息填入 Gemini 对话框：
1. 打开 Chrome / Edge 的 `chrome://extensions/`，开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择仓库内的 `t3-gemini-bridge-extension` 目录。
3. 打开扩展弹窗，填写服务地址（默认 `http://127.0.0.1:18080`）与 `local-dev-mcp/data/config.json` 中自动生成的 `localEventToken`，绑定你的 Gemini 标签页即可。

### 6. （可选）接入本机 Magpie MCP Hub 启用反向派单（Reverse Dispatch）

如需让本机 **Orca / T3 Code / Codex** 直接派单给网页端 Gemini，可在 Magpie MCP Hub 中注册独立 stdio MCP 入口 `local-dev-mcp/src/gemini-web-client-mcp.js`（服务名如 `gemini-web-bridge`，自动读取本机 `local-dev-mcp/data/config.json` 中的端口与 `localEventToken`，无需硬编码 Token），暴露 4 个本地工具：
- `gemini_web_dispatch(prompt, projectPath, callerType?, callerSessionId?, mode?, title?)`：创建并派发任务（默认并发上限 `1`，支持 `new_chat` 后台防休眠新标签页或 `reuse_worker` 复用专用 Worker 标签页）；
- `gemini_web_status(taskId)`：查询单任务状态、绑定 `chatUrl`、结果摘要与改动文件；
- `gemini_web_wait(taskId, timeoutSeconds?, pollIntervalSeconds?)`：阻塞轮询等待终态（适合 Codex 等同步型客户端）；
- `gemini_web_list(limit?, status?)`：列出近期反向派单任务及运行/排队计数。

网页端 Gemini 收到自动包装的 `@Local Windows Dev Mcp` 任务提示词后，受防死循环约束禁止再反向调用 `orca_*` / `t3_*` 派回发起方，并在完成后调用公网 MCP 工具 `gemini_task_report` 结单（若超时未调用，扩展在回复稳定 ≥ 5 秒 + 3 秒宽限后触发 DOM 兜底结单），服务端自动唤醒原 Orca 会话 / T3 线程并推进队列下一任务。

### 7. （可选）配置开机自启（Windows 计划任务）

在仓库根目录执行（自动使用当前目录路径）：

```powershell
$repo = (Get-Location).Path
$user = "$env:USERDOMAIN\$env:USERNAME"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)

Register-ScheduledTask -TaskName 'LocalDevMCP server' `
  -Action (New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$repo\local-dev-mcp\start-local-dev-mcp.vbs`"") `
  -Trigger $trigger -Settings $settings -Force

Register-ScheduledTask -TaskName 'LocalDevMCP frpc' `
  -Action (New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$repo\frpc\start-frpc.vbs`"") `
  -Trigger $trigger -Settings $settings -Force
```

---

## 四、整条链路与安全护栏

1. 本机 `local-dev-mcp` 仅监听 **`127.0.0.1:18080`**（不直接暴露到局域网或公网）。
2. 本机 `frpc` 主动连接公网 `frps` 服务器，将公网服务器 `18080` 端口隧道映射到本机 `127.0.0.1:18080`。
3. 公网 Nginx 提供 HTTPS 与反向代理，对外暴露 `https://<你的域名>/mcp`。
4. 网页版 Gemini 通过 OAuth 2.1（PKCE `S256` + 管理员密码确认）获取 Token 后调用本地开发工具。

### 内置安全护栏（`local-dev-mcp/src/guardrails.js`）
- 基于 `realpath` 严格校验所有文件读写、搜索和命令执行必须处于 `allowedRoots` 白名单目录内。
- 严格拒绝访问敏感文件/目录：`local-dev-mcp/data/`（含 `config.json` 与运行时 `*.json`）、`local-dev-mcp/logs/`、`local-dev-mcp/src/config.js`、`frpc/frpc.toml`、`auth-state.json`、`orca-runtime.json`、`.env`/`.env.*`（放行 `.env.example` / `.env.sample` / `.env.template`）及 `*.key`/`*.pem`/`*.p12`/`*.pfx` 等凭据文件。
- 对 `local-dev-mcp/src` 仅开放只读读取并禁止写入；放行 `t3-gemini-bridge-extension/` 与 `docs/` 的正常读写。
- 拦截高危系统命令、递归删除、跨盘符跳转与环境变量注入；修改文件前自动生成检查点快照，支持 `list_checkpoints` / `rollback_checkpoint` 一键回滚；提供严格白名单重启/热重载工具 `restart_local_app`（仅允许 `t3-usage-tray`、`local-dev-mcp` 与 `t3-gemini-bridge-extension` / 别名 `reload-extension`）。
- 可选接入本机 Magpie MCP Hub（`magpie_list_tools` / `magpie_call_tool`，强制拦截 `run_code`）与本机 T3 Code / Orca 编排交接（`t3_*` / `orca_*`）。

---

## 五、本机代理 / TUN 注意事项

如本机运行了 `v2rayN` / `sing-box`（TUN 模式），建议在分流规则中把下面任一项设为 **Direct（直连）**，防止 `frpc` 隧道断连或延迟升高：
- 进程名：`<repo-root>\frpc\frpc.exe`
- 或目标服务器 IP：`<your-frps-ip>/32`

---

## 六、常用管理与测试命令（PowerShell）

在仓库根目录执行：

```powershell
# 1. 本机健康检查
curl.exe -s http://127.0.0.1:18080/healthz

# 2. 查看实时日志 / 审计日志
Get-Content .\frpc\logs\frpc.log -Tail 30 -Wait
Get-Content .\local-dev-mcp\logs\server.log -Tail 30 -Wait
Get-Content .\local-dev-mcp\logs\audit-*.jsonl -Tail 30

# 3. 运行单元测试
node .\local-dev-mcp\tests\local-mcp-endpoints.test.mjs
node .\local-dev-mcp\tests\reverse-dispatch.test.mjs
node .\t3-gemini-bridge-extension\tests\route-queue.test.js
node .\t3-gemini-bridge-extension\tests\reverse-dispatch.test.js

# 4. 手动停止后台进程
Get-Process frpc -ErrorAction SilentlyContinue | Stop-Process -Force
Get-NetTCPConnection -LocalPort 18080 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

---

## 七、效果演示（端到端闭环截图）

1. **Gemini 网页端已绑定自定义连接器并列出本地 25 个 MCP 工具**

   ![Gemini 自定义连接器列表与授权工具](docs/images/11-gemini-connector-tools.png)

2. **在 Gemini 网页端输入问题并 `@` 挂载本机 MCP 连接器**

   ![在 Gemini 网页端输入问题并挂载 Local Windows Dev Mcp](docs/images/01-gemini-ask-mcp.png)

3. **Gemini 远程调用本机工具分析项目架构与代码**

   ![Gemini 调用本机 MCP 分析项目结构](docs/images/02-gemini-mcp-analyze.png)

4. **在对话中直接让 Gemini 安排本地 T3 Code 进一步排查**

   ![让 Gemini 安排本地 T3 Code 读取提交记录](docs/images/03-gemini-dispatch-t3.png)

5. **Gemini 通过 `t3_handoff_start` 拉起本地 T3 Code 新线程**

   ![Gemini 已启动本地 T3 Code 线程](docs/images/04-gemini-t3-started.png)

6. **本地 T3 Code 桌面端自动接管并开始执行只读分析任务**

   ![本地 T3 Code 桌面端执行任务中](docs/images/05-t3-desktop-running.png)

7. **本地 T3 Code 任务执行完成并输出完整提交时间线**

   ![本地 T3 Code 任务执行完成](docs/images/06-t3-desktop-completed.png)

8. **`T3 Gemini Bridge` 扩展监听到本地 SSE 完成事件，自动将回调消息填入原 Gemini 会话并发送**

   ![扩展自动将 T3 完成回调填入原 Gemini 会话并发送](docs/images/07-extension-auto-callback.png)

9. **Gemini 自动读取 T3 Code 的最新输出并继续汇总呈现给用户**

   ![Gemini 自动读取 T3 结果并回复](docs/images/08-gemini-read-t3-result.png)

10. **Chrome 加载 `T3 Gemini Bridge` 扩展（开发者模式）**

    ![Chrome 加载 T3 Gemini Bridge 扩展](docs/images/10-chrome-extension-installed.png)

11. **`T3 Gemini Bridge` 浏览器扩展弹窗面板（本机 SSE 状态、标签页绑定与防串台路由）**

    ![T3 Gemini Bridge 扩展弹窗面板](docs/images/09-extension-popup.png)
