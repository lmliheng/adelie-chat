# Adelie Chat — VS Code 插件

在 VS Code 侧栏和 Adelie 智能体对话，并在编辑器里提供代码补全与代码生成。扩展连的是同一个 Adelie 服务端，所以侧栏里的**项目、智能体、会话历史、默认模型**就是桌面版那份数据：可以继续桌面上的会话，消息也会写回同一个会话。

Adelie 桌面端是单用户模式，**没有账号密码**：扩展在装着桌面端的电脑上（或 Remote-SSH 到 Adelie 主机上）会自动读取本机 Adelie 数据根里的 `api-token` 与 `server.lock`，免密连上桌面端的内嵌服务。连不上时才需要在侧栏填服务端地址并用账号密码登录（服务端/网页版模式），或粘贴本机 API 令牌手动连接。

## 功能

- **侧栏对话**
  - 登录后同步服务端的项目、智能体和最近的会话（最多 100 条，按最近活动排序）。
  - 选择历史会话继续聊天，流式显示回复、思考过程（可折叠）、工具调用和待审批操作；审批卡片上可直接点「允许 / 拒绝」。
  - 连续的工具调用合并成一个可展开的折叠组（显示「已执行 N 个工具步骤」和工具名摘要），不再每个调用占满屏幕。
  - 每轮回复下方显示本轮 token 用量、缓存命中、输出 token、生成速度（tok/s）和按模型定价估算的费用。
  - 输入框上方的「模型 / 思考 / 权限」下拉可以随时切换当前会话的模型、思考等级和审批模式；没有选中会话时这三个选择会带到下一个新建的会话。
  - 「＋ 新对话」在当前 VS Code 工作区新建 Adelie 会话（当前在服务端看不到该目录时自动退回临时工作区）。
  - 运行中可以「停止」；发送框支持 Enter 发送、Shift+Enter 换行，忙时消息会排队（`queueIfBusy`）。
- **内联代码提示**
  - 在编辑器里输入停顿后自动请求补全（默认 350ms 防抖），按 `Tab` 接受；`Alt+\` 可手动触发 VS Code 的内联建议。
  - 补全走服务端 `POST /api/projects/:projectId/complete`，使用项目的默认模型，不产生会话记录、也不暴露模型密钥。
- **代码生成 / 修改**
  - 命令面板「Adelie: 生成代码…」（`Ctrl+Alt+G` / `Cmd+Alt+G`，也可在编辑器右键菜单）：输入指令，把生成的代码插入光标处（若选中了文本则替换选区）。
  - 右键「Adelie: 用指令修改选中代码…」：选中一段代码，输入修改要求，直接替换选区。
  - 写入编辑器后可直接 `Ctrl+Z` 撤销。

## 安装

构建好的包：`adelie-chat-0.1.10.vsix`（也放了一份在下载站的 `downloads/adelie-chat/` 下）。安装方式任选：

- 命令行：`code --install-extension adelie-chat-0.1.10.vsix`
- 或在 VS Code 扩展面板右上角「…」→「从 VSIX 安装…」。

> 如果 VS Code 通过 Remote-SSH 连到 Adelie 所在主机，扩展运行在远端主机上，直接读那台主机的 `~/.adelie/data/api-token` 和 `server.lock` 自动连接。如果 VS Code 在另一台电脑上本地打开，而 Adelie 跑在别的机器上，请把服务端地址填成那台机器的 Adelie 地址，并用账号密码或粘贴对应数据根的 `api-token` 连接。

## 配置与连接

1. 打开左侧活动栏的 **Adelie** 图标（或命令面板「Adelie: 打开对话侧栏」）。
2. 一般情况下不用操作：扩展会依次尝试 `adelieChat.tokenFile`、`ADELIE_HOME` / `PENGUIN_HOME` 环境变量、`~/.adelie/data/api-token`、`~/.penguin/data/api-token`，配合对应数据根 `server.lock` 里的端口免密连接本机桌面端/服务端。
3. 连不上时侧栏会出现连接页：
   - 点「免密连接桌面端」重新扫描本机数据根（桌面端要先启动）；
   - 或在「本机 API 令牌」里粘贴数据根下的 `api-token` 文本；
   - 或用账号密码登录服务端（`http://localhost:4000` 是桌面端默认端口；`http://localhost:7777` 等按实际服务端地址填。本机桌面端请用 `localhost`，不要改成 `127.0.0.1`（桌面端把 `127.0.0.1` 当作预览隔离地址，接口会返回 401））。
   - 凭据保存在 VS Code 的 SecretStorage 里，密码不会保存。本机令牌在 Adelie 每次重启后会换新，扩展会从数据根自动重读，不用手动更新。
4. 在设置（`settings.json`）里可调：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `adelieChat.serverUrl` | `http://localhost:4000` | Adelie 服务端地址（自动发现按 `server.lock` 的端口连；这里是没找到锁或连接远程服务端时用的地址） |
| `adelieChat.tokenFile` | 空 | 本机 Adelie 数据根 `api-token` 的路径；留空按上面的默认位置找 |
| `adelieChat.inlineCompletion.enabled` | `true` | 是否启用内联补全 |
| `adelieChat.inlineCompletion.auto` | `true` | 关闭后只在手动触发（`Alt+\`）时补全 |
| `adelieChat.inlineCompletion.debounceMs` | `350` | 输入停顿多少毫秒后请求补全 |
| `adelieChat.inlineCompletion.maxTokens` | `160` | 内联补全的输出 token 上限 |
| `adelieChat.codeCompletion.maxTokens` | `2048` | 生成代码/修改选中代码的输出 token 上限 |

## 服务端要求

代码补全/生成使用新增的纯文本补全接口：

```
POST /api/projects/:projectId/complete   { prompt, maxTokens? }
→ { ok: true, text } | { ok: false, cause, error }
```

它在项目默认模型上做一次不建会话、不带工具的补全，使用项目里已配置的模型密钥。内联补全和代码生成命令依赖这个接口；旧版服务端会返回 404，插件会在输出面板提示升级服务端。使用前请确认项目默认模型已配置可用的模型密钥。

侧栏的登录、项目/智能体/会话同步与聊天流式显示不依赖这个新接口，旧版服务端也能用。

## 开发与测试

```bash
npm install
npm run compile          # TypeScript → dist/
npm test                 # 26 条单测：SSE 解析、HTTP 客户端、本机令牌发现、会话视图模型、补全提示词
npm run package          # 生成 adelie-chat-0.1.10.vsix
```

## 已知边界

- 界面与流式渲染只覆盖主会话消息：子智能体（`origin`）消息不显示，工具输出不展开。
- 侧栏不提供新建项目/智能体、修改模型配置、审批模式切换等管理操作，这些仍走 Adelie 桌面/网页版；侧栏只同步与使用已有数据。
- 内联补全依赖服务端项目默认模型，网络往返较慢；对超大文件（>400KB 或超过 8000 行）自动不请求补全。
- 服务端 `completeText` 单次超时 60 秒，`maxTokens` 上限 4096。
