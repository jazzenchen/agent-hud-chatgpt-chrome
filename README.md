# Agent HUD for ChatGPT (`custom-chatgpt`)

Manifest V3 Chrome Extension + zero-dependency Node.js Native Messaging bridge that connects **ChatGPT** (both standard conversations `https://chatgpt.com/`, `/c/*`, `/g/*` and **Dot** `/dots/*`) to **Agent HUD** via Agent HUD's port-free `custom-bridge.sock` Unix domain socket (Protocol v1).

将 **ChatGPT**（同时支持普通对话 `/`、`/c/*`、`/g/*` 与 **Dot** 组件 `/dots/*`）免端口接入 **Agent HUD** 的标准自定义插件系统（`custom-chatgpt`）。基于 Chrome Manifest V3 + Native Messaging + Unix Domain Socket，不占用任何本地 TCP/HTTP 端口。

---

## Architecture / 架构

```text
ChatGPT Tab (https://chatgpt.com/, /c/<id>, /dots/<id>)
  ↕ chrome.runtime messaging
Extension Service Worker (extension/background.js)
  ↕ Chrome Native Messaging (unified built-in host: app.agenthud.bridge)
Agent HUD Built-in Bridge Relay → <data_dir>/custom-bridge.sock (custom-chatgpt)

  ↳ Legacy fallback: app.agenthud.chatgpt (host/bridge.mjs, Node.js >= 20)
    ↳ Local CLI: ~/.agent-hud/bridges/chatgpt-ctl.sock (scripts/ctl.mjs)
```

---

## Requirements / 环境要求

- Google Chrome (or Chromium-based browser)
- Agent HUD with built-in `app.agenthud.bridge` support (no Node.js or terminal script needed!)
- *(Optional, legacy fallback only)* Node.js `>= 20` if using `scripts/install.sh` / `host/bridge.mjs`

---

## Installation (Zero-Config Auto-Discovery) / 零配置安装

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (开发者模式).
3. Click **Load unpacked** (加载已解压的扩展程序) and select the `extension/` directory in this repository.
   - The extension uses a deterministic manifest `key` (Extension ID: `gmhcfccihngfkpdeacamkohmhlffgjpc`) and automatically connects to Agent HUD's built-in `app.agenthud.bridge` Native Messaging host.
4. Open **Agent HUD → Settings → Experimental → Custom agents** (设置 → 实验性功能 → 自定义 Agent).
5. **ChatGPT** will appear automatically under connected browser extensions — click **Enable** (启用) with one click.

### Legacy / Standalone Node.js Bridge Fallback (Optional) / 备用独立桥接脚本

If you are running an older Agent HUD build without built-in `app.agenthud.bridge`, or want to use `scripts/ctl.mjs` directly via `~/.agent-hud/bridges/chatgpt-ctl.sock`, you can still install the standalone Node.js host:

```bash
./scripts/install.sh gmhcfccihngfkpdeacamkohmhlffgjpc
```

This script:
- Resolves your `node` binary (>= 20) and generates an executable `host/run-bridge.sh` wrapper (so Chrome's minimal macOS `PATH` always finds Node).
- Writes `app.agenthud.chatgpt.json` into Chrome's `NativeMessagingHosts` directory pointing to `host/run-bridge.sh`.
- Registers `"custom-chatgpt": "ChatGPT"` in Agent HUD's `custom-agents.json` (preserving existing entries).

Reload the extension once in `chrome://extensions` after running `install.sh`.

---

## Usage & Verification / 使用与调试

1. Open any ChatGPT conversation (`https://chatgpt.com/`, `/c/<id>`) or Dot page (`https://chatgpt.com/dots/<id>`).
2. Click the extension toolbar icon to check **Native Host**, **Agent HUD**, and **Active ChatGPT Sessions**.
3. Use `scripts/ctl.mjs` to test commands locally via `~/.agent-hud/bridges/chatgpt-ctl.sock`:

```bash
# Check bridge and active sessions / 查看桥接与活跃会话状态
node scripts/ctl.mjs status

# Focus the ChatGPT tab / 聚焦 ChatGPT 标签页
node scripts/ctl.mjs focus

# Send a message to the active ChatGPT / Dot tab / 向当前 ChatGPT 或 Dot 发送消息
node scripts/ctl.mjs send "Hello from Agent HUD"

# Interrupt streaming / 中断生成
node scripts/ctl.mjs interrupt

# Start a new ChatGPT session / 新建 ChatGPT 会话
node scripts/ctl.mjs start
```

---

## Protocol v1 & Events / 协议与事件

- **Agent ID**: `custom-chatgpt` (`ChatGPT`, including Dot)
- **Capabilities**: `{ "send": true, "start": true, "interrupt": true, "focus": true, "quota": false, "hud_call": true, "files": true, "downloads": true }`
- **Upstream events**: `session.created` (including sidebar conversation sync), `session.turn.started`, `session.turn.completed`, `session.waiting`, `session.ended`
- **Downstream commands**: `send_message` (immediate async delivery ack; supports `attachments` and cross-session navigation), `start_session`, `interrupt`, `focus`, `sync_quota`
- **Multimodal & Media**:
  - Local file attachments (`attachments: [{ name, mime, base64 }]`) are attached to ChatGPT / Dot via `DataTransfer` before submitting.
  - Generated images, videos, and downloadable files in completed assistant turns are automatically downloaded via `chrome.downloads` into `agent-hud/custom-chatgpt/<session_id>/` and emitted asynchronously with `session.turn.completed` (`message` + `files`).
- **Reverse control (`hud_call` / `hud_result`)**:
  - Click **Copy / Inject Agent HUD Context** in the extension popup to fetch live local sessions via `hud_call("list_sessions", { scope: "recent" })` and inject them into the ChatGPT / Dot composer.
  - When ChatGPT outputs a fenced ```` ```agenthud ```` JSON block (`list_sessions`, `send_message`, `start_session`, `get_message`, `list_models`), a **Run in Agent HUD** confirmation bar appears beneath the block; clicking **Run in Agent HUD** executes the call and automatically sends the result back to ChatGPT (with a **Resend** fallback button).

## Environment Variables / 环境变量

- `AGENTHUD_DATA_DIR` / `AGENT_HUD_DATA_DIR`: Override Agent HUD data directory (contains `custom-bridge.sock` and `custom-agents.json`).
- `AGENT_HUD_BRIDGE_SOCK`: Direct path to `custom-bridge.sock`.
- `AGENT_HUD_BIN`: Path to `agent-hud` binary for fallback hook reporting (default `~/.agent-hud/bin/agent-hud`).
- `CHATGPT_CTL_SOCK`: Override local control socket path (default `~/.agent-hud/bridges/chatgpt-ctl.sock`).
- `CHROME_NMH_DIR`: Override `NativeMessagingHosts` directory used by `scripts/install.sh`.
