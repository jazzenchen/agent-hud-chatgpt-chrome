(() => {
  if (globalThis.__agentHudDotsAdapterInstalled) {
    return;
  }
  globalThis.__agentHudDotsAdapterInstalled = true;

  const SELECTORS = {
    composerContainer: "[data-dot-composer]",
    composerInput: [
      '[data-dot-composer] .ProseMirror[contenteditable="true"][role="textbox"]',
      '.ProseMirror[contenteditable="true"][role="textbox"][aria-label="Message"]',
      '[contenteditable="true"][role="textbox"]',
      "#prompt-textarea",
      "textarea",
    ],
    sendButton: [
      '[data-dot-composer] button[aria-label="Send"]',
      'button[data-testid="send-button"]',
      '[data-dot-composer] button[aria-label*="Send" i]',
      'button[aria-label*="Send" i]',
      'button[type="submit"]',
    ],
    stopButton: [
      '[data-dot-composer] button[aria-label*="Stop" i]',
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Cancel" i]',
    ],
    typingIndicator: '.typing-indicator[role="status"]',
    workingIndicator: ".working-indicator",
    messageArticles: 'article[data-dot-message="true"], article.message-row',
    requestCard: '[data-dot-request-card="true"]',
    requestAction: '[data-dot-request-action="true"]',
    headerControls: "[data-dot-header-controls]",
    newChatButton: 'header button[aria-label="New chat"]',
  };

  let currentSessionId = null;
  let currentTurnId = null;
  let turnCounter = 0;
  let isStreaming = false;
  let lastUserMessageKey = null;
  let lastAssistantMessageKey = null;
  let lastWaitingCardKey = null;
  let lastObservedUrl = location.href;
  let evalScheduled = false;
  let observer = null;

  function queryFirst(selectors, root = document) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function sanitizeSessionId(raw) {
    if (!raw || typeof raw !== "string") {
      return null;
    }
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!cleaned) {
      return null;
    }
    return cleaned.slice(0, 240);
  }

  function isDotsRoute(pathname = location.pathname) {
    return pathname === "/dots" || pathname.startsWith("/dots/");
  }

  function extractSessionId() {
    const match = location.pathname.match(/^\/dots\/([^/?#]+)/);
    if (match && match[1]) {
      return sanitizeSessionId(decodeURIComponent(match[1]));
    }
    const composer = document.querySelector(SELECTORS.composerContainer);
    const attrVal = composer?.getAttribute("data-dot-composer");
    if (attrVal && attrVal !== "true" && attrVal.length > 4) {
      return sanitizeSessionId(attrVal);
    }
    return null;
  }

  function extractTitle(sessionId) {
    const docTitle = (document.title || "").trim();
    if (docTitle && docTitle !== "Dot" && docTitle !== "ChatGPT") {
      return docTitle.slice(0, 120);
    }
    const header = document.querySelector(SELECTORS.headerControls);
    const headerHeading = header?.querySelector("h1, h2, [role='heading']");
    const headerText = (headerHeading?.textContent || "").trim();
    if (headerText && headerText !== "Dot") {
      return headerText.slice(0, 120);
    }
    const shortId = sessionId ? sessionId.slice(0, 8) : "";
    return shortId ? `ChatGPT Dot (${shortId})` : "ChatGPT Dot";
  }

  function getMessageArticles() {
    const main = document.querySelector("main") || document.body;
    if (!main) {
      return [];
    }
    return Array.from(main.querySelectorAll(SELECTORS.messageArticles));
  }

  function classifyArticle(article) {
    const quoteAuthor = (article.getAttribute("data-dot-quote-author") || "").toLowerCase();
    if (article.classList.contains("self") || quoteAuthor === "you" || quoteAuthor === "user") {
      return "user";
    }
    return "assistant";
  }

  function getArticleKey(article, index) {
    const msgId = article.getAttribute("data-message-id");
    if (msgId) {
      return msgId;
    }
    const role = classifyArticle(article);
    const sample = (article.textContent || "").trim().slice(0, 64);
    return `${role}:${index}:${sample}`;
  }

  function extractArticleText(article) {
    if (!article) {
      return "";
    }
    const raw = (article.innerText || article.textContent || "").trim();
    return raw.slice(0, 4000);
  }

  function detectStreaming() {
    const typing = document.querySelector(SELECTORS.typingIndicator);
    if (typing && typing.getAttribute("data-visible") === "true") {
      return true;
    }
    const working = document.querySelector(SELECTORS.workingIndicator);
    if (working && working.getAttribute("data-visible") === "true") {
      return true;
    }
    const stopBtn = queryFirst(SELECTORS.stopButton);
    if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) {
      return true;
    }
    return false;
  }

  function detectWaitingCard() {
    const cards = Array.from(document.querySelectorAll(SELECTORS.requestCard));
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      const card = cards[i];
      const actions = Array.from(card.querySelectorAll(SELECTORS.requestAction)).filter(
        (btn) => !btn.disabled && btn.offsetParent !== null
      );
      if (actions.length > 0) {
        const labels = actions
          .map((btn) => (btn.textContent || "").trim())
          .filter(Boolean)
          .slice(0, 4);
        const article = card.closest("article");
        const key = `${article?.getAttribute("data-message-id") || "card"}:${labels.join("|")}`;
        return {
          key,
          message:
            labels.length > 0
              ? `Waiting for action: ${labels.join(" / ")}`
              : "Waiting for user action in ChatGPT Dots",
        };
      }
    }
    return null;
  }

  async function emitEvent(event) {
    try {
      await chrome.runtime.sendMessage({
        type: "dots.event",
        event,
        title: extractTitle(event.session_id),
        url: location.href,
      });
    } catch {
      // Extension context may be reloading; ignore cleanly.
    }
  }

  async function registerSession(sessionId, state = "idle") {
    try {
      await chrome.runtime.sendMessage({
        type: "dots.register",
        sessionId,
        title: extractTitle(sessionId),
        url: location.href,
        state,
      });
    } catch {
      // Ignore if extension context invalidated.
    }
  }

  function snapshotExistingMessages() {
    const articles = getMessageArticles();
    lastUserMessageKey = null;
    lastAssistantMessageKey = null;
    for (let i = 0; i < articles.length; i += 1) {
      const role = classifyArticle(articles[i]);
      const key = getArticleKey(articles[i], i);
      if (role === "user") {
        lastUserMessageKey = key;
      } else {
        lastAssistantMessageKey = key;
      }
    }
    const waiting = detectWaitingCard();
    lastWaitingCardKey = waiting ? waiting.key : null;
  }

  async function handleSessionTransition(nextSessionId) {
    if (currentSessionId && currentSessionId !== nextSessionId) {
      const endedId = currentSessionId;
      currentSessionId = null;
      currentTurnId = null;
      isStreaming = false;
      await emitEvent({
        type: "session.ended",
        session_id: endedId,
        reason: "navigated",
      });
    }

    if (nextSessionId && nextSessionId !== currentSessionId) {
      currentSessionId = nextSessionId;
      currentTurnId = null;
      turnCounter = 0;
      isStreaming = detectStreaming();
      snapshotExistingMessages();
      await emitEvent({
        type: "session.created",
        session_id: currentSessionId,
        title: extractTitle(currentSessionId),
      });
      await registerSession(currentSessionId, isStreaming ? "running" : "idle");
    }
  }

  async function evaluateState() {
    const urlChanged = location.href !== lastObservedUrl;
    if (urlChanged) {
      lastObservedUrl = location.href;
    }

    if (!isDotsRoute()) {
      if (currentSessionId) {
        await handleSessionTransition(null);
      }
      return;
    }

    const sessionId = extractSessionId();
    if (sessionId !== currentSessionId) {
      await handleSessionTransition(sessionId);
    }

    if (!currentSessionId) {
      return;
    }

    const articles = getMessageArticles();
    let newestUser = null;
    let newestAssistant = null;
    for (let i = 0; i < articles.length; i += 1) {
      const article = articles[i];
      const role = classifyArticle(article);
      const key = getArticleKey(article, i);
      if (role === "user") {
        newestUser = { key, article };
      } else {
        newestAssistant = { key, article };
      }
    }

    const streamingNow = detectStreaming();

    if (newestUser && newestUser.key !== lastUserMessageKey) {
      lastUserMessageKey = newestUser.key;
      turnCounter += 1;
      currentTurnId = `turn_${Date.now()}_${turnCounter}`;
      isStreaming = true;
      await emitEvent({
        type: "session.turn.started",
        session_id: currentSessionId,
        turn_id: currentTurnId,
        prompt: extractArticleText(newestUser.article),
      });
      return;
    }

    if (streamingNow && !isStreaming) {
      isStreaming = true;
      if (!currentTurnId) {
        turnCounter += 1;
        currentTurnId = `turn_${Date.now()}_${turnCounter}`;
      }
      await emitEvent({
        type: "session.turn.started",
        session_id: currentSessionId,
        turn_id: currentTurnId,
      });
      return;
    }

    if (!streamingNow && isStreaming) {
      isStreaming = false;
      const completedTurnId = currentTurnId || `turn_${Date.now()}`;
      currentTurnId = null;
      const message = newestAssistant ? extractArticleText(newestAssistant.article) : "";
      if (newestAssistant) {
        lastAssistantMessageKey = newestAssistant.key;
      }
      await emitEvent({
        type: "session.turn.completed",
        session_id: currentSessionId,
        turn_id: completedTurnId,
        message,
      });
    } else if (!streamingNow && newestAssistant && newestAssistant.key !== lastAssistantMessageKey) {
      // Proactive Dot update pushed without a preceding user turn (common in ChatGPT Dots).
      lastAssistantMessageKey = newestAssistant.key;
      turnCounter += 1;
      const proactiveTurnId = `dot_${Date.now()}_${turnCounter}`;
      await emitEvent({
        type: "session.turn.completed",
        session_id: currentSessionId,
        turn_id: proactiveTurnId,
        message: extractArticleText(newestAssistant.article),
      });
    }

    const waiting = detectWaitingCard();
    if (waiting && waiting.key !== lastWaitingCardKey) {
      lastWaitingCardKey = waiting.key;
      await emitEvent({
        type: "session.waiting",
        session_id: currentSessionId,
        message: waiting.message,
      });
    } else if (!waiting) {
      lastWaitingCardKey = null;
    }
  }

  function scheduleEvaluation() {
    if (evalScheduled) {
      return;
    }
    evalScheduled = true;
    requestAnimationFrame(() => {
      evalScheduled = false;
      void evaluateState();
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForComposer(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = queryFirst(SELECTORS.composerInput);
      if (el && el.offsetParent !== null) {
        return el;
      }
      await sleep(100);
    }
    return null;
  }

  function setComposerValue(el, text) {
    el.focus();

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = Object.getPrototypeOf(el);
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor?.set) {
        descriptor.set.call(el, text);
      } else {
        el.value = text;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    // ProseMirror / contenteditable safe insertion
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (!inserted || (el.textContent || "").trim() !== text.trim()) {
      el.textContent = "";
      const p = document.createElement("p");
      p.textContent = text;
      el.appendChild(p);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        })
      );
    }
  }

  async function executeSendMessage(text) {
    if (!text || typeof text !== "string") {
      return { ok: false, session_id: currentSessionId || "", error: "Message text is required" };
    }
    const composer = await waitForComposer(4000);
    if (!composer) {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT Dots composer not found",
      };
    }

    setComposerValue(composer, text);

    // Wait briefly for ProseMirror/React to enable the Send button.
    let sendBtn = null;
    for (let i = 0; i < 15; i += 1) {
      const candidate = queryFirst(SELECTORS.sendButton);
      if (candidate && !candidate.disabled) {
        sendBtn = candidate;
        break;
      }
      await sleep(60);
    }

    if (sendBtn) {
      sendBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }

    scheduleEvaluation();
    return { ok: true, session_id: currentSessionId || extractSessionId() || "" };
  }

  async function executeInterrupt() {
    const stopBtn = queryFirst(SELECTORS.stopButton);
    if (stopBtn && !stopBtn.disabled && stopBtn.offsetParent !== null) {
      stopBtn.click();
      scheduleEvaluation();
      return { ok: true, session_id: currentSessionId || "" };
    }

    const composer = queryFirst(SELECTORS.composerInput);
    if (composer) {
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true,
        })
      );
      return { ok: true, session_id: currentSessionId || "" };
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: "No active streaming control found to interrupt",
    };
  }

  async function executeStartSession(cmd) {
    if (!location.pathname.startsWith("/dots")) {
      location.assign("https://chatgpt.com/dots");
      return { ok: true, session_id: "" };
    }

    const newBtn = document.querySelector(SELECTORS.newChatButton);
    if (newBtn && !newBtn.disabled) {
      newBtn.click();
      await sleep(300);
    } else if (location.pathname !== "/dots") {
      location.assign("https://chatgpt.com/dots");
      return { ok: true, session_id: "" };
    }

    if (cmd?.text) {
      return await executeSendMessage(cmd.text);
    }

    return { ok: true, session_id: extractSessionId() || "" };
  }

  async function handleCommand(cmd) {
    if (!cmd || typeof cmd !== "object") {
      return { ok: false, error: "Invalid command payload" };
    }

    if (cmd.action === "send_message") {
      return await executeSendMessage(cmd.text);
    }
    if (cmd.action === "interrupt") {
      return await executeInterrupt();
    }
    if (cmd.action === "start_session") {
      return await executeStartSession(cmd);
    }
    if (cmd.action === "focus") {
      window.focus();
      const composer = queryFirst(SELECTORS.composerInput);
      if (composer) {
        composer.focus();
      }
      return { ok: true, session_id: currentSessionId || extractSessionId() || "" };
    }
    if (cmd.action === "sync_quota") {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT Dots does not expose quota telemetry",
      };
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: `Unsupported action: ${cmd.action}`,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "dots.command") {
      return false;
    }
    (async () => {
      try {
        const result = await handleCommand(message.command);
        sendResponse(result);
      } catch (err) {
        sendResponse({
          ok: false,
          session_id: currentSessionId || "",
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  });

  function hookHistory() {
    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;

    history.pushState = function patchedPushState(...args) {
      const ret = origPushState.apply(this, args);
      scheduleEvaluation();
      return ret;
    };

    history.replaceState = function patchedReplaceState(...args) {
      const ret = origReplaceState.apply(this, args);
      scheduleEvaluation();
      return ret;
    };

    window.addEventListener("popstate", scheduleEvaluation);
    window.addEventListener("pagehide", () => {
      if (currentSessionId) {
        void emitEvent({
          type: "session.ended",
          session_id: currentSessionId,
          reason: "page_unloaded",
        });
      }
    });
  }

  function startObserver() {
    if (observer) {
      observer.disconnect();
    }
    observer = new MutationObserver(() => {
      scheduleEvaluation();
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-visible", "disabled", "data-dot-composer", "data-message-id"],
    });
  }

  hookHistory();
  startObserver();
  void evaluateState();
})();
