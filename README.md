# Agent HUD for ChatGPT Dots (`custom-dots`)

Manifest V3 Chrome Extension + zero-dependency Node.js Native Messaging bridge that connects **ChatGPT Dots** (`https://chatgpt.com/dots/*`) to **Agent HUD** via Agent HUD's port-free `custom-bridge.sock` Unix domain socket (Protocol v1).

将 **ChatGPT Dots**（`https://chatgpt.com/dots/*`）免端口接入 **Agent HUD** 的标准自定义插件系统（`custom-dots`）。基于 Chrome Manifest V3 + Native Messaging + Unix Domain Socket，不占用任何本地 TCP/HTTP 端口。

---

## Architecture / 架构

```text
ChatGPT Dots Tab (https://chatgpt.com/dots/<id>)
  ↕ chrome.runtime messaging
Extension Service Worker (extension/background.js)
  ↕ Chrome Native Messaging (stdio, 4-byte LE length-prefixed JSON)
Native Host Bridge (host/bridge.mjs, Node.js >= 20, zero dependencies)
  ↕ NDJSON over Unix Domain Socket (<data_dir>/custom-bridge.sock)
Agent HUD (custom-dots)
  ↳ Fallback: ~/.agent-hud/bin/agent-hud hook custom-dots (upstream events)
  ↳ Local CLI: ~/.agent-hud/bridges/dots-ctl.sock (scripts/ctl.mjs)
```

---

## Requirements / 环境要求

- Google Chrome (or Chromium-based browser)
- Node.js `>= 20`
- Agent HUD with custom agent support (`custom-agents.json` / `custom-bridge.sock`)

---

## Installation / 安装步骤

### 1. Load Unpacked Extension / 加载扩展

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (开发者模式).
3. Click **Load unpacked** (加载已解压的扩展程序) and select the `extension/` directory in this repository.
4. Copy the generated 32-character **Extension ID**.

### 2. Install Native Messaging Host & Register `custom-dots` / 安装本地桥接并注册

```bash
./scripts/install.sh <YOUR_CHROME_EXTENSION_ID>
```

This script:
- Resolves your `node` binary (>= 20) and generates an executable `host/run-bridge.sh` wrapper (so Chrome's minimal macOS `PATH` always finds Node).
- Writes `app.agenthud.dots.json` into Chrome's `NativeMessagingHosts` directory pointing to `host/run-bridge.sh`.
- Registers `"custom-dots": "ChatGPT Dots"` in Agent HUD's `custom-agents.json` (preserving existing entries).

Reload the extension once in `chrome://extensions` after running `install.sh`.

---

## Usage & Verification / 使用与调试

1. Open any ChatGPT Dots conversation (`https://chatgpt.com/dots/<id>`).
2. Click the extension toolbar icon to check **Native Host**, **Agent HUD**, and **Active Dots Sessions**.
3. Use `scripts/ctl.mjs` to test commands locally via `~/.agent-hud/bridges/dots-ctl.sock`:

```bash
# Check bridge and active sessions / 查看桥接与活跃会话状态
node scripts/ctl.mjs status

# Focus the ChatGPT Dots tab / 聚焦 ChatGPT Dots 标签页
node scripts/ctl.mjs focus

# Send a message to the active Dot / 向当前 Dot 发送消息
node scripts/ctl.mjs send "Hello from Agent HUD"

# Interrupt streaming / 中断生成
node scripts/ctl.mjs interrupt

# Start a new Dot session / 新建 Dot 会话
node scripts/ctl.mjs start
```

---

## Protocol v1 & Events / 协议与事件

- **Agent ID**: `custom-dots` (`ChatGPT Dots`)
- **Capabilities**: `{ "send": true, "start": true, "interrupt": true, "focus": true, "quota": false }`
- **Upstream events**: `session.created`, `session.turn.started`, `session.turn.completed`, `session.waiting`, `session.ended`
- **Downstream commands**: `send_message`, `start_session`, `interrupt`, `focus`, `sync_quota`

## Environment Variables / 环境变量

- `AGENTHUD_DATA_DIR` / `AGENT_HUD_DATA_DIR`: Override Agent HUD data directory (contains `custom-bridge.sock` and `custom-agents.json`).
- `AGENT_HUD_BRIDGE_SOCK`: Direct path to `custom-bridge.sock`.
- `AGENT_HUD_BIN`: Path to `agent-hud` binary for fallback hook reporting (default `~/.agent-hud/bin/agent-hud`).
- `DOTS_CTL_SOCK`: Override local control socket path (default `~/.agent-hud/bridges/dots-ctl.sock`).
- `CHROME_NMH_DIR`: Override `NativeMessagingHosts` directory used by `scripts/install.sh`.
