const NATIVE_HOST_NAME = "app.agenthud.dots";
const RECONNECT_ALARM = "dots-native-reconnect";
const DEFAULT_STORAGE = {
  nativeState: "disconnected",
  hudConnected: false,
  lastError: "",
  eventCount: 0,
  sessions: {},
};

// Non-serializable runtime handle; all app/session state lives in chrome.storage.session.
let nativePort = null;
const pendingPings = new Map();

async function getState() {
  const stored = await chrome.storage.session.get(Object.keys(DEFAULT_STORAGE));
  return { ...DEFAULT_STORAGE, ...stored };
}

async function patchState(patch) {
  await chrome.storage.session.set(patch);
}

async function updateBadge(nativeState, hudConnected) {
  try {
    if (nativeState === "connected" && hudConnected) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10a37f" });
    } else if (nativeState === "connected") {
      await chrome.action.setBadgeText({ text: "…" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d29922" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge errors if action is unavailable during shutdown.
  }
}

async function scheduleReconnect(delayMinutes = 0.25) {
  try {
    await chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: delayMinutes });
  } catch {
    // Ignore alarm scheduling errors.
  }
}

function sendToNative(message) {
  if (!nativePort) {
    return false;
  }
  try {
    nativePort.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

async function ensureNativeConnected() {
  if (nativePort) {
    return true;
  }
  await patchState({ nativeState: "connecting", lastError: "" });
  await updateBadge("connecting", false);

  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;

    port.onMessage.addListener((msg) => {
      void handleNativeMessage(msg);
    });

    port.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
      nativePort = null;
      for (const [id, resolver] of pendingPings.entries()) {
        resolver({ ok: false, error: errMsg });
        pendingPings.delete(id);
      }
      void (async () => {
        await patchState({
          nativeState: "disconnected",
          hudConnected: false,
          lastError: errMsg,
        });
        await updateBadge("disconnected", false);
        await scheduleReconnect(0.25);
      })();
    });

    await patchState({ nativeState: "connected", lastError: "" });
    await updateBadge("connected", false);
    sendToNative({ type: "bridge.hello", source: "extension", version: 1 });
    return true;
  } catch (err) {
    nativePort = null;
    const message = err?.message || String(err);
    await patchState({
      nativeState: "disconnected",
      hudConnected: false,
      lastError: message,
    });
    await updateBadge("disconnected", false);
    await scheduleReconnect(0.5);
    return false;
  }
}

async function findTargetTab(sessionId) {
  const { sessions } = await getState();
  if (sessionId) {
    for (const entry of Object.values(sessions)) {
      if (entry.sessionId === sessionId) {
        try {
          const tab = await chrome.tabs.get(entry.tabId);
          if (tab && tab.id !== undefined) {
            return tab;
          }
        } catch {
          // Tab no longer exists.
        }
      }
    }
  }

  const tabs = await chrome.tabs.query({ url: ["https://chatgpt.com/dots*"] });
  if (tabs.length > 0) {
    const active = tabs.find((t) => t.active);
    return active || tabs[0];
  }

  const allChatGptTabs = await chrome.tabs.query({ url: ["https://chatgpt.com/*"] });
  if (allChatGptTabs.length > 0) {
    return allChatGptTabs.find((t) => t.active) || allChatGptTabs[0];
  }

  return null;
}

async function focusTab(tab) {
  if (!tab || tab.id === undefined) {
    return { ok: false, error: "No ChatGPT Dots tab found" };
  }
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  await chrome.tabs.update(tab.id, { active: true });
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "dots.command", command: { action: "focus" } });
  } catch {
    // Content script focus is best-effort after Chrome activates the tab.
  }
  return { ok: true };
}

async function dispatchCommandToTab(cmd) {
  const action = cmd?.action;
  const cmdId = cmd?.id || `cmd_${Date.now()}`;

  if (action === "sync_quota") {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: "ChatGPT Dots does not expose quota telemetry",
    };
  }

  if (action === "start_session") {
    let tab = await findTargetTab(null);
    if (!tab) {
      tab = await chrome.tabs.create({ url: "https://chatgpt.com/dots", active: true });
      return {
        type: "command_result",
        id: cmdId,
        ok: true,
        session_id: "",
      };
    }

    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await chrome.tabs.update(tab.id, { active: true });

    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: "dots.command",
        command: cmd,
      });
      return {
        type: "command_result",
        id: cmdId,
        ok: Boolean(res?.ok),
        session_id: res?.session_id || cmd?.session_id || "",
        ...(res?.error ? { error: String(res.error) } : {}),
      };
    } catch {
      await chrome.tabs.update(tab.id, { url: "https://chatgpt.com/dots" });
      return {
        type: "command_result",
        id: cmdId,
        ok: true,
        session_id: "",
      };
    }
  }

  const targetTab = await findTargetTab(cmd?.session_id);
  if (!targetTab || targetTab.id === undefined) {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: "No matching ChatGPT Dots tab is open",
    };
  }

  if (action === "focus") {
    const focused = await focusTab(targetTab);
    return {
      type: "command_result",
      id: cmdId,
      ok: focused.ok,
      session_id: cmd?.session_id || "",
      ...(focused.error ? { error: focused.error } : {}),
    };
  }

  try {
    const res = await chrome.tabs.sendMessage(targetTab.id, {
      type: "dots.command",
      command: cmd,
    });
    return {
      type: "command_result",
      id: cmdId,
      ok: Boolean(res?.ok),
      session_id: res?.session_id || cmd?.session_id || "",
      ...(res?.error ? { error: String(res.error) } : {}),
    };
  } catch (err) {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: err?.message || "Failed to reach ChatGPT Dots content script",
    };
  }
}

async function handleNativeMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  if (msg.type === "bridge.status") {
    const hudConnected = Boolean(msg.hudConnected);
    await patchState({
      nativeState: "connected",
      hudConnected,
      lastError: msg.error || "",
    });
    await updateBadge("connected", hudConnected);
    return;
  }

  if (msg.type === "bridge.pong") {
    const hudConnected = Boolean(msg.hudConnected);
    await patchState({ nativeState: "connected", hudConnected, lastError: "" });
    await updateBadge("connected", hudConnected);
    const resolver = pendingPings.get(msg.id);
    if (resolver) {
      pendingPings.delete(msg.id);
      resolver({ ok: true, hudConnected });
    }
    return;
  }

  if (msg.type === "command") {
    const result = await dispatchCommandToTab(msg);
    sendToNative(result);
  }
}

async function recordAndForwardEvent(tabId, event, meta = {}) {
  if (!event || typeof event !== "object" || !event.type || !event.session_id) {
    return;
  }

  const state = await getState();
  const sessions = { ...(state.sessions || {}) };
  const tabKey = String(tabId);

  if (event.type === "session.ended") {
    delete sessions[tabKey];
  } else {
    const prev = sessions[tabKey] || {};
    let sessionState = prev.state || "idle";
    if (event.type === "session.turn.started") sessionState = "running";
    else if (event.type === "session.turn.completed") sessionState = "idle";
    else if (event.type === "session.waiting") sessionState = "waiting";

    sessions[tabKey] = {
      tabId,
      sessionId: event.session_id,
      title: event.title || meta.title || prev.title || "ChatGPT Dot",
      url: meta.url || prev.url || "",
      state: sessionState,
      updatedAt: Date.now(),
    };
  }

  await ensureNativeConnected();
  const sent = sendToNative({ type: "event", event });
  await patchState({
    sessions,
    eventCount: sent ? (state.eventCount || 0) + 1 : state.eventCount || 0,
  });
}

async function pingNativeHost() {
  const ok = await ensureNativeConnected();
  if (!ok) {
    const state = await getState();
    return { ok: false, error: state.lastError || "Native host unavailable" };
  }

  const id = `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingPings.has(id)) {
        pendingPings.delete(id);
        resolve({ ok: false, error: "Ping timed out" });
      }
    }, 3000);

    pendingPings.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });

    if (!sendToNative({ type: "bridge.ping", id })) {
      clearTimeout(timer);
      pendingPings.delete(id);
      resolve({ ok: false, error: "Failed to post ping to native host" });
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureNativeConnected();
    await scheduleReconnect(1);
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureNativeConnected();
    await scheduleReconnect(1);
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void (async () => {
      await ensureNativeConnected();
      await scheduleReconnect(1);
    })();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const state = await getState();
    const tabKey = String(tabId);
    const existing = state.sessions?.[tabKey];
    if (!existing) {
      return;
    }
    const nextSessions = { ...(state.sessions || {}) };
    delete nextSessions[tabKey];
    await patchState({ sessions: nextSessions });
    await ensureNativeConnected();
    sendToNative({
      type: "event",
      event: {
        type: "session.ended",
        session_id: existing.sessionId,
        reason: "tab_closed",
      },
    });
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== "object") {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }

    if (message.type === "dots.event") {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) {
        await recordAndForwardEvent(tabId, message.event, {
          title: message.title || sender.tab?.title,
          url: message.url || sender.tab?.url,
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "dots.register") {
      const tabId = sender.tab?.id;
      if (tabId !== undefined && message.sessionId) {
        const state = await getState();
        const sessions = { ...(state.sessions || {}) };
        sessions[String(tabId)] = {
          tabId,
          sessionId: message.sessionId,
          title: message.title || sender.tab?.title || "ChatGPT Dot",
          url: message.url || sender.tab?.url || "",
          state: message.state || "idle",
          updatedAt: Date.now(),
        };
        await patchState({ sessions });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "popup.get_status") {
      await ensureNativeConnected();
      const state = await getState();
      sendResponse(state);
      return;
    }

    if (message.type === "popup.ping") {
      const res = await pingNativeHost();
      sendResponse(res);
      return;
    }

    if (message.type === "popup.reconnect") {
      if (nativePort) {
        try {
          nativePort.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        nativePort = null;
      }
      const ok = await ensureNativeConnected();
      sendResponse({ ok });
      return;
    }

    if (message.type === "popup.focus") {
      let tab = null;
      if (message.tabId !== undefined) {
        try {
          tab = await chrome.tabs.get(message.tabId);
        } catch {
          tab = null;
        }
      }
      if (!tab) {
        tab = await findTargetTab(message.sessionId);
      }
      const res = await focusTab(tab);
      sendResponse(res);
      return;
    }

    sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
  })();
  return true;
});

void ensureNativeConnected();
