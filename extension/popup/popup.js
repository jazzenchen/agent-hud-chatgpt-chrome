const statusPill = document.getElementById("status-pill");
const nativeStatusEl = document.getElementById("native-status");
const hudStatusEl = document.getElementById("hud-status");
const eventCountEl = document.getElementById("event-count");
const errorBannerEl = document.getElementById("error-banner");
const sessionCountEl = document.getElementById("session-count");
const sessionListEl = document.getElementById("session-list");
const btnInjectHud = document.getElementById("btn-inject-hud");
const btnFocus = document.getElementById("btn-focus");
const btnPing = document.getElementById("btn-ping");
const btnReconnect = document.getElementById("btn-reconnect");
const feedbackEl = document.getElementById("feedback");

function setFeedback(text) {
  feedbackEl.textContent = text;
}

function renderSessions(sessions) {
  sessionListEl.textContent = "";
  const entries = Object.values(sessions || {});
  sessionCountEl.textContent = String(entries.length);

  if (entries.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No active ChatGPT tabs detected.";
    sessionListEl.appendChild(empty);
    btnFocus.disabled = true;
    return;
  }

  btnFocus.disabled = false;
  entries.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  for (const session of entries) {
    const li = document.createElement("li");
    li.className = "session-item";

    const meta = document.createElement("div");
    meta.className = "session-meta";

    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = session.title || "ChatGPT";

    const sub = document.createElement("span");
    sub.className = "session-id";
    const stateLabel = session.state ? ` · ${session.state}` : "";
    sub.textContent = `${session.sessionId.slice(0, 28)}${stateLabel}`;

    meta.appendChild(title);
    meta.appendChild(sub);

    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "session-focus-btn";
    focusBtn.textContent = "Focus";
    focusBtn.addEventListener("click", async () => {
      try {
        const res = await chrome.runtime.sendMessage({
          type: "popup.focus",
          tabId: session.tabId,
          sessionId: session.sessionId,
        });
        setFeedback(res?.ok ? `Focused ${session.title || "ChatGPT tab"}.` : (res?.error || "Focus failed."));
      } catch (err) {
        setFeedback(String(err));
      }
    });

    li.appendChild(meta);
    li.appendChild(focusBtn);
    sessionListEl.appendChild(li);
  }
}

function renderStatus(state) {
  const nativeState = state?.nativeState || "disconnected";
  const hudConnected = Boolean(state?.hudConnected);
  const hudEnabled = Boolean(state?.hudEnabled ?? hudConnected);
  const activeHost = state?.activeHost || "";

  statusPill.className = "pill";
  if (nativeState === "connected" && hudConnected && hudEnabled) {
    statusPill.classList.add("pill-connected");
    statusPill.textContent = "Connected";
  } else if (nativeState === "connected" && hudConnected) {
    statusPill.classList.add("pill-connecting");
    statusPill.textContent = "Pending Enable";
  } else if (nativeState === "connected") {
    statusPill.classList.add("pill-connecting");
    statusPill.textContent = "Host Only";
  } else if (nativeState === "connecting") {
    statusPill.classList.add("pill-connecting");
    statusPill.textContent = "Connecting";
  } else {
    statusPill.classList.add("pill-disconnected");
    statusPill.textContent = "Disconnected";
  }

  nativeStatusEl.textContent = activeHost ? `${nativeState} (${activeHost})` : nativeState;
  if (hudConnected && hudEnabled) {
    hudStatusEl.textContent = "Connected & Enabled";
  } else if (hudConnected) {
    hudStatusEl.textContent = "Discovered — Enable in Settings";
  } else {
    hudStatusEl.textContent = "Waiting for Agent HUD";
  }
  eventCountEl.textContent = String(state?.eventCount || 0);

  if (state?.lastError) {
    errorBannerEl.textContent = state.lastError;
    errorBannerEl.classList.remove("hidden");
  } else {
    errorBannerEl.textContent = "";
    errorBannerEl.classList.add("hidden");
  }

  renderSessions(state?.sessions || {});
}

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup.get_status" });
    renderStatus(res);
  } catch (err) {
    setFeedback(`Unable to read status: ${err.message || err}`);
  }
}

btnInjectHud.addEventListener("click", async () => {
  setFeedback("Fetching Agent HUD sessions…");
  btnInjectHud.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup.inject_hud_context" });
    if (!res?.ok) {
      setFeedback(res?.error || "Unable to fetch Agent HUD context.");
      return;
    }
    if (res.text) {
      try {
        await navigator.clipboard.writeText(res.text);
      } catch {
        // Clipboard write is best-effort if popup loses focus.
      }
    }
    if (res.injected) {
      setFeedback(`Injected ${res.sessionCount} session(s) into composer & copied.`);
    } else {
      setFeedback(`Copied ${res.sessionCount} session(s) to clipboard (open ChatGPT to inject).`);
    }
  } catch (err) {
    setFeedback(String(err));
  } finally {
    btnInjectHud.disabled = false;
  }
});

btnFocus.addEventListener("click", async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup.focus" });
    setFeedback(res?.ok ? "Focused ChatGPT tab." : (res?.error || "No ChatGPT tab found."));
  } catch (err) {
    setFeedback(String(err));
  }
});

btnPing.addEventListener("click", async () => {
  setFeedback("Pinging native host…");
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup.ping" });
    if (res?.ok) {
      setFeedback(`Pong (${res.hudConnected ? "Agent HUD connected" : "bridge reachable"})`);
    } else {
      setFeedback(res?.error || "Ping failed.");
    }
    await refresh();
  } catch (err) {
    setFeedback(String(err));
  }
});

btnReconnect.addEventListener("click", async () => {
  setFeedback("Reconnecting native host…");
  try {
    await chrome.runtime.sendMessage({ type: "popup.reconnect" });
    await refresh();
    setFeedback("Reconnect triggered.");
  } catch (err) {
    setFeedback(String(err));
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "session") {
    void refresh();
  }
});

void refresh();
