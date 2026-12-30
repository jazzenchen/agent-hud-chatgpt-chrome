#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_ID = "custom-chatgpt";
const AGENT_NAME = "ChatGPT";
const PROTOCOL_VERSION = 1;
const EXTENSION_ID = "gmhcfccihngfkpdeacamkohmhlffgjpc";
const CAPABILITIES = {
  send: true,
  start: true,
  interrupt: true,
  focus: true,
  quota: false,
  hud_call: true,
  files: true,
  downloads: true,
};

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ICON_PATH = path.resolve(BRIDGE_DIR, "..", "extension", "icons", "icon-48.png");

function loadIconDataUrl() {
  try {
    const buf = fs.readFileSync(ICON_PATH);
    if (buf.length > 0 && buf.length <= 24 * 1024) {
      return `data:image/png;base64,${buf.toString("base64")}`;
    }
  } catch {
    // Ignore missing icon file.
  }
  return "";
}

const AGENT_ICON = loadIconDataUrl();

const HOME = os.homedir();
const CTL_DIR = path.join(HOME, ".agent-hud", "bridges");
const CTL_SOCK = process.env.CHATGPT_CTL_SOCK || path.join(CTL_DIR, "chatgpt-ctl.sock");
const HOOK_BIN = process.env.AGENT_HUD_BIN || path.join(HOME, ".agent-hud", "bin", "agent-hud");
const MAX_NATIVE_MSG_BYTES = 1024 * 1024;

let hudSocket = null;
let hudConnected = false;
let activeHudSockPath = null;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
let hudBuffer = "";
let ctlServer = null;
let shuttingDown = false;

const pendingCtlCommands = new Map();
const activeSessions = new Map();

function log(level, message, extra) {
  const suffix = extra ? ` ${JSON.stringify(extra)}` : "";
  process.stderr.write(`[chatgpt-bridge][${level}] ${message}${suffix}\n`);
}

function getCandidateSocketPaths() {
  const candidates = [];
  const pushUnique = (p) => {
    if (p && !candidates.includes(p)) {
      candidates.push(p);
    }
  };

  if (process.env.AGENT_HUD_BRIDGE_SOCK) {
    pushUnique(process.env.AGENT_HUD_BRIDGE_SOCK);
  }
  if (process.env.AGENTHUD_DATA_DIR) {
    pushUnique(path.join(process.env.AGENTHUD_DATA_DIR, "custom-bridge.sock"));
  }
  if (process.env.AGENT_HUD_DATA_DIR) {
    pushUnique(path.join(process.env.AGENT_HUD_DATA_DIR, "custom-bridge.sock"));
  }

  if (process.platform === "darwin") {
    const appSupport = path.join(HOME, "Library", "Application Support");
    pushUnique(path.join(appSupport, "app.agenthud.mac", "custom-bridge.sock"));
    pushUnique(path.join(appSupport, "app.agenthud.next", "custom-bridge.sock"));
    pushUnique(path.join(appSupport, "AgentHUD", "custom-bridge.sock"));
    pushUnique(path.join(appSupport, "AgentHUDPrivate", "custom-bridge.sock"));
  } else {
    const xdgData = process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share");
    pushUnique(path.join(xdgData, "app.agenthud.linux", "custom-bridge.sock"));
    pushUnique(path.join(xdgData, "agent-hud", "custom-bridge.sock"));
  }

  return candidates;
}

function resolveHudSocketPath() {
  const candidates = getCandidateSocketPaths();
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] || null;
}

function writeNativeMessage(obj) {
  try {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    if (body.length > MAX_NATIVE_MSG_BYTES) {
      log("warn", "Dropping oversized native message", { bytes: body.length });
      return;
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([header, body]));
  } catch (err) {
    log("error", "Failed writing native message", { error: err.message });
  }
}

function notifyExtensionStatus(error = "") {
  writeNativeMessage({
    type: "bridge.status",
    hudConnected,
    socketPath: activeHudSockPath,
    ...(error ? { error } : {}),
  });
}

function writeHudLine(obj) {
  if (!hudSocket || !hudConnected || hudSocket.destroyed) {
    return false;
  }
  try {
    hudSocket.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch (err) {
    log("warn", "Failed writing to Agent HUD socket", { error: err.message });
    return false;
  }
}

function fallbackHookEvent(event) {
  if (!fs.existsSync(HOOK_BIN)) {
    return;
  }
  try {
    const child = spawn(HOOK_BIN, ["hook", AGENT_ID], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    child.on("error", (err) => {
      log("warn", "Fallback hook spawn failed", { error: err.message });
    });
    child.stdin.end(`${JSON.stringify(event)}\n`);
  } catch (err) {
    log("warn", "Fallback hook error", { error: err.message });
  }
}

function scheduleHudReconnect() {
  if (shuttingDown || reconnectTimer) {
    return;
  }
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 10000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToHud();
  }, delay);
}

function handleHudLine(line) {
  if (!line.trim()) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    log("warn", "Invalid JSON from Agent HUD", { error: err.message });
    return;
  }

  if (msg && (msg.type === "command" || msg.type === "hud_result" || msg.type === "status" || msg.type === "hello_ack")) {
    writeNativeMessage(msg);
  }
}

function connectToHud() {
  if (shuttingDown || hudSocket) {
    return;
  }

  const sockPath = resolveHudSocketPath();
  if (!sockPath || !fs.existsSync(sockPath)) {
    hudConnected = false;
    activeHudSockPath = sockPath;
    notifyExtensionStatus();
    scheduleHudReconnect();
    return;
  }

  activeHudSockPath = sockPath;
  const socket = net.createConnection({ path: sockPath });
  hudSocket = socket;
  hudBuffer = "";

  socket.on("connect", () => {
    hudConnected = true;
    reconnectDelayMs = 1000;
    log("info", "Connected to Agent HUD custom bridge", { sockPath });

    writeHudLine({
      type: "hello",
      agent_id: AGENT_ID,
      name: AGENT_NAME,
      ...(AGENT_ICON ? { icon: AGENT_ICON } : {}),
      version: PROTOCOL_VERSION,
      browser: "Chrome",
      extension_id: EXTENSION_ID,
      capabilities: CAPABILITIES,
    });
    notifyExtensionStatus();
  });

  socket.on("data", (chunk) => {
    hudBuffer += chunk.toString("utf8");
    let nlIndex = hudBuffer.indexOf("\n");
    while (nlIndex !== -1) {
      const line = hudBuffer.slice(0, nlIndex);
      hudBuffer = hudBuffer.slice(nlIndex + 1);
      handleHudLine(line);
      nlIndex = hudBuffer.indexOf("\n");
    }
  });

  socket.on("error", (err) => {
    log("warn", "Agent HUD socket error", { error: err.message, sockPath });
  });

  socket.on("close", () => {
    if (hudSocket === socket) {
      hudSocket = null;
    }
    hudConnected = false;
    notifyExtensionStatus();
    scheduleHudReconnect();
  });
}

function trackSessionFromEvent(event) {
  if (!event || !event.session_id) {
    return;
  }
  if (event.type === "session.ended") {
    activeSessions.delete(event.session_id);
    return;
  }
  const prev = activeSessions.get(event.session_id) || {};
  activeSessions.set(event.session_id, {
    session_id: event.session_id,
    title: event.title || prev.title || AGENT_NAME,
    last_event: event.type,
    updated_at: new Date().toISOString(),
  });
}

function handleNativeMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  if (msg.type === "bridge.hello") {
    notifyExtensionStatus();
    return;
  }

  if (msg.type === "bridge.ping") {
    writeNativeMessage({
      type: "bridge.pong",
      id: msg.id || "",
      hudConnected,
      socketPath: activeHudSockPath,
    });
    return;
  }

  if (msg.type === "event" && msg.event) {
    trackSessionFromEvent(msg.event);
    const sent = writeHudLine({ type: "event", event: msg.event });
    if (!sent) {
      fallbackHookEvent(msg.event);
    }
    return;
  }

  if (msg.type === "quota") {
    writeHudLine({
      type: "quota",
      provider: msg.provider || "chatgpt",
      quota: msg.quota || {},
    });
    return;
  }

  if (msg.type === "hud_call") {
    const sent = writeHudLine(msg);
    if (!sent) {
      writeNativeMessage({
        type: "hud_result",
        id: msg.id || "",
        ok: false,
        error: "Agent HUD is not connected",
      });
    }
    return;
  }

  if (msg.type === "command_result") {
    const ctlPending = pendingCtlCommands.get(msg.id);
    if (ctlPending) {
      clearTimeout(ctlPending.timer);
      pendingCtlCommands.delete(msg.id);
      ctlPending.resolve(msg);
      return;
    }
    writeHudLine(msg);
  }
}

function setupNativeStdin() {
  let incoming = Buffer.alloc(0);

  process.stdin.on("data", (chunk) => {
    incoming = Buffer.concat([incoming, chunk]);
    while (incoming.length >= 4) {
      const length = incoming.readUInt32LE(0);
      if (length === 0 || length > MAX_NATIVE_MSG_BYTES) {
        log("error", "Invalid native message frame length", { length });
        shutdown(1);
        return;
      }
      if (incoming.length < 4 + length) {
        break;
      }
      const payloadBuf = incoming.subarray(4, 4 + length);
      incoming = incoming.subarray(4 + length);

      try {
        const msg = JSON.parse(payloadBuf.toString("utf8"));
        handleNativeMessage(msg);
      } catch (err) {
        log("warn", "Failed parsing native message JSON", { error: err.message });
      }
    }
  });

  process.stdin.on("end", () => {
    log("info", "Chrome disconnected native messaging stdin; exiting");
    shutdown(0);
  });

  process.stdin.on("error", (err) => {
    log("error", "Native stdin error", { error: err.message });
    shutdown(1);
  });
}

function sendCommandForCtl(cmd) {
  const id = cmd.id || `ctl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const payload = {
    type: "command",
    id,
    action: cmd.action,
    ...(cmd.session_id ? { session_id: cmd.session_id } : {}),
    ...(cmd.text !== undefined ? { text: cmd.text } : {}),
    ...(cmd.title !== undefined ? { title: cmd.title } : {}),
    ...(cmd.require_reply ? { require_reply: true } : {}),
    ...(cmd.timeout_ms !== undefined ? { timeout_ms: cmd.timeout_ms } : {}),
    ...(Array.isArray(cmd.attachments) && cmd.attachments.length > 0
      ? { attachments: cmd.attachments }
      : {}),
  };

  const waitMs = cmd.require_reply
    ? Math.max(15000, (Number(cmd.timeout_ms) || 120000) + 5000)
    : 15000;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCtlCommands.delete(id);
      resolve({
        type: "command_result",
        id,
        ok: false,
        session_id: cmd.session_id || "",
        error: "Timed out waiting for Chrome extension response",
      });
    }, waitMs);

    pendingCtlCommands.set(id, { resolve, timer });
    writeNativeMessage(payload);
  });
}

function setupControlSocket() {
  try {
    fs.mkdirSync(CTL_DIR, { recursive: true, mode: 0o700 });
    if (fs.existsSync(CTL_SOCK)) {
      fs.unlinkSync(CTL_SOCK);
    }
  } catch (err) {
    log("warn", "Unable to prepare control socket directory", { error: err.message });
    return;
  }

  ctlServer = net.createServer((client) => {
    let buf = "";
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          void handleCtlRequest(client, line);
        }
        idx = buf.indexOf("\n");
      }
    });
  });

  ctlServer.on("error", (err) => {
    log("warn", "Control socket server error", { error: err.message });
  });

  ctlServer.listen(CTL_SOCK, () => {
    try {
      fs.chmodSync(CTL_SOCK, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX filesystems.
    }
    log("info", "Control socket listening", { ctlSock: CTL_SOCK });
  });
}

async function handleCtlRequest(client, line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    client.end(`${JSON.stringify({ ok: false, error: "Invalid JSON" })}\n`);
    return;
  }

  if (req.type === "status") {
    const response = {
      ok: true,
      agent_id: AGENT_ID,
      name: AGENT_NAME,
      version: PROTOCOL_VERSION,
      capabilities: CAPABILITIES,
      hud_connected: hudConnected,
      hud_socket: activeHudSockPath,
      ctl_socket: CTL_SOCK,
      sessions: Array.from(activeSessions.values()),
    };
    client.end(`${JSON.stringify(response)}\n`);
    return;
  }

  if (req.type === "command") {
    const result = await sendCommandForCtl(req);
    client.end(`${JSON.stringify(result)}\n`);
    return;
  }

  client.end(`${JSON.stringify({ ok: false, error: `Unsupported request type: ${req.type}` })}\n`);
}

function shutdown(code = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  for (const { timer } of pendingCtlCommands.values()) {
    clearTimeout(timer);
  }
  pendingCtlCommands.clear();

  if (hudSocket && !hudSocket.destroyed) {
    hudSocket.destroy();
  }
  if (ctlServer) {
    try {
      ctlServer.close();
    } catch {
      // Ignore close errors.
    }
  }
  try {
    if (fs.existsSync(CTL_SOCK)) {
      fs.unlinkSync(CTL_SOCK);
    }
  } catch {
    // Ignore unlink errors.
  }

  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

setupNativeStdin();
setupControlSocket();
connectToHud();
