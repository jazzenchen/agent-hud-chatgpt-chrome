(() => {
  if (globalThis.__agentHudChatgptAdapterInstalled) {
    return;
  }
  globalThis.__agentHudChatgptAdapterInstalled = true;

  const SELECTORS = {
    // Dot-specific selectors (verified on live https://chatgpt.com/dots/<id>)
    dotComposerContainer: "[data-dot-composer]",
    dotComposerInput: [
      '[data-dot-composer] .ProseMirror[contenteditable="true"][role="textbox"]',
      '.ProseMirror[contenteditable="true"][role="textbox"][aria-label="Message"]',
    ],
    dotSendButton: [
      '[data-dot-composer] button[aria-label="Send"]',
      '[data-dot-composer] button[aria-label*="Send" i]',
    ],
    dotStopButton: [
      '[data-dot-composer] button[aria-label*="Stop" i]',
      '[data-dot-composer] button[aria-label*="Cancel" i]',
    ],
    dotTypingIndicator: '.typing-indicator[role="status"]',
    dotWorkingIndicator: ".working-indicator",
    dotMessageArticles: 'article[data-dot-message="true"], article.message-row',
    dotRequestCard: '[data-dot-request-card="true"]',
    dotRequestAction: '[data-dot-request-action="true"]',
    dotHeaderControls: "[data-dot-header-controls]",

    // Standard ChatGPT selectors (/, /c/<id>, /g/<gptId>)
    chatComposerInput: [
      "#prompt-textarea",
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea[data-id="root"]',
      "textarea",
    ],
    chatSendButton: [
      'button[data-testid="send-button"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label*="Send" i]',
      'form button[type="submit"]',
    ],
    chatStopButton: [
      'button[data-testid="stop-button"]',
      'button[aria-label="Stop streaming"]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Cancel" i]',
    ],
    chatMessageNodes: '[data-message-author-role], article[data-testid^="conversation-turn-"]',
    newChatButton: [
      'a[data-testid="create-new-chat-button"]',
      'button[data-testid="create-new-chat-button"]',
      'header button[aria-label="New chat"]',
      'button[aria-label="New chat"]',
    ],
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

  function isSupportedChatGptRoute(pathname = location.pathname) {
    if (isDotsRoute(pathname)) return true;
    if (pathname === "/" || pathname === "") return true;
    if (pathname.startsWith("/c/") || pathname.startsWith("/g/")) return true;
    return false;
  }

  function extractSessionId() {
    const pathname = location.pathname;

    // 1. ChatGPT Dot route: /dots/<id>
    const dotMatch = pathname.match(/^\/dots\/([^/?#]+)/);
    if (dotMatch && dotMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(dotMatch[1]));
    }
    if (isDotsRoute(pathname)) {
      const composer = document.querySelector(SELECTORS.dotComposerContainer);
      const attrVal = composer?.getAttribute("data-dot-composer");
      if (attrVal && attrVal !== "true" && attrVal.length > 4) {
        return sanitizeSessionId(attrVal);
      }
      return "dots-home";
    }

    // 2. Standard ChatGPT conversation: /c/<id> or /g/<gptId>/c/<id>
    const convMatch = pathname.match(/\/c\/([^/?#]+)/);
    if (convMatch && convMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(convMatch[1]));
    }

    // 3. Custom GPT landing page: /g/<gptId>
    const gptMatch = pathname.match(/^\/g\/([^/?#]+)/);
    if (gptMatch && gptMatch[1]) {
      return sanitizeSessionId(`gpt-${decodeURIComponent(gptMatch[1])}`);
    }

    // 4. Root new chat page: /
    if (pathname === "/" || pathname === "") {
      return "chatgpt-home";
    }

    return null;
  }

  function extractTitle(sessionId) {
    const docTitle = (document.title || "").trim();
    if (docTitle && docTitle !== "Dot" && docTitle !== "ChatGPT") {
      return docTitle.slice(0, 120);
    }
    if (isDotsRoute()) {
      const header = document.querySelector(SELECTORS.dotHeaderControls);
      const headerHeading = header?.querySelector("h1, h2, [role='heading']");
      const headerText = (headerHeading?.textContent || "").trim();
      if (headerText && headerText !== "Dot") {
        return headerText.slice(0, 120);
      }
      const shortId = sessionId ? sessionId.slice(0, 8) : "";
      return shortId && sessionId !== "dots-home" ? `ChatGPT Dot (${shortId})` : "ChatGPT Dot";
    }
    const shortId = sessionId ? sessionId.slice(0, 8) : "";
    return shortId && sessionId !== "chatgpt-home" ? `ChatGPT (${shortId})` : "ChatGPT";
  }

  function getComposerInput() {
    if (isDotsRoute()) {
      return (
        queryFirst(SELECTORS.dotComposerInput) ||
        queryFirst(SELECTORS.chatComposerInput)
      );
    }
    return (
      queryFirst(SELECTORS.chatComposerInput) ||
      queryFirst(SELECTORS.dotComposerInput)
    );
  }

  function getSendButton() {
    const candidates = isDotsRoute()
      ? [...SELECTORS.dotSendButton, ...SELECTORS.chatSendButton]
      : [...SELECTORS.chatSendButton, ...SELECTORS.dotSendButton];
    return queryFirst(candidates);
  }

  function getStopButton() {
    const candidates = isDotsRoute()
      ? [...SELECTORS.dotStopButton, ...SELECTORS.chatStopButton]
      : [...SELECTORS.chatStopButton, ...SELECTORS.dotStopButton];
    return queryFirst(candidates);
  }

  function getMessageNodes() {
    const main = document.querySelector("main") || document.body;
    if (!main) {
      return [];
    }
    if (isDotsRoute()) {
      const dotNodes = Array.from(main.querySelectorAll(SELECTORS.dotMessageArticles));
      if (dotNodes.length > 0) {
        return dotNodes;
      }
    }
    const roleNodes = Array.from(main.querySelectorAll("[data-message-author-role]"));
    if (roleNodes.length > 0) {
      return roleNodes;
    }
    return Array.from(main.querySelectorAll(SELECTORS.chatMessageNodes));
  }

  function classifyNode(node) {
    const authorRole = (node.getAttribute("data-message-author-role") || "").toLowerCase();
    if (authorRole === "user") return "user";
    if (authorRole === "assistant") return "assistant";

    const quoteAuthor = (node.getAttribute("data-dot-quote-author") || "").toLowerCase();
    if (node.classList.contains("self") || quoteAuthor === "you" || quoteAuthor === "user") {
      return "user";
    }
    if (quoteAuthor === "dot") {
      return "assistant";
    }

    const nestedRole = node.querySelector("[data-message-author-role]")?.getAttribute("data-message-author-role");
    if (nestedRole === "user") return "user";
    return "assistant";
  }

  function getNodeKey(node, index) {
    const msgId =
      node.getAttribute("data-message-id") ||
      node.querySelector("[data-message-id]")?.getAttribute("data-message-id") ||
      node.getAttribute("data-testid");
    if (msgId) {
      return msgId;
    }
    const role = classifyNode(node);
    const sample = (node.textContent || "").trim().slice(0, 64);
    return `${role}:${index}:${sample}`;
  }

  function extractNodeText(node) {
    if (!node) {
      return "";
    }
    const raw = (node.innerText || node.textContent || "").trim();
    return raw.slice(0, 4000);
  }

  function detectStreaming() {
    if (isDotsRoute()) {
      const typing = document.querySelector(SELECTORS.dotTypingIndicator);
      if (typing && typing.getAttribute("data-visible") === "true") {
        return true;
      }
      const working = document.querySelector(SELECTORS.dotWorkingIndicator);
      if (working && working.getAttribute("data-visible") === "true") {
        return true;
      }
    }
    const stopBtn = getStopButton();
    if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) {
      return true;
    }
    if (document.querySelector(".result-streaming")) {
      return true;
    }
    return false;
  }

  function detectWaitingCard() {
    if (!isDotsRoute()) {
      return null;
    }
    const cards = Array.from(document.querySelectorAll(SELECTORS.dotRequestCard));
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      const card = cards[i];
      const actions = Array.from(card.querySelectorAll(SELECTORS.dotRequestAction)).filter(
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
              : "Waiting for user action in ChatGPT Dot",
        };
      }
    }
    return null;
  }

  async function emitEvent(event) {
    try {
      await chrome.runtime.sendMessage({
        type: "chatgpt.event",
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
        type: "chatgpt.register",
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
    const nodes = getMessageNodes();
    lastUserMessageKey = null;
    lastAssistantMessageKey = null;
    for (let i = 0; i < nodes.length; i += 1) {
      const role = classifyNode(nodes[i]);
      const key = getNodeKey(nodes[i], i);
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

    if (!isSupportedChatGptRoute()) {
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

    const nodes = getMessageNodes();
    let newestUser = null;
    let newestAssistant = null;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const role = classifyNode(node);
      const key = getNodeKey(node, i);
      if (role === "user") {
        newestUser = { key, node };
      } else {
        newestAssistant = { key, node };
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
        prompt: extractNodeText(newestUser.node),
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
      const message = newestAssistant ? extractNodeText(newestAssistant.node) : "";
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
      // Proactive update pushed without a preceding user turn (common in ChatGPT Dots).
      lastAssistantMessageKey = newestAssistant.key;
      turnCounter += 1;
      const proactiveTurnId = `turn_${Date.now()}_${turnCounter}`;
      await emitEvent({
        type: "session.turn.completed",
        session_id: currentSessionId,
        turn_id: proactiveTurnId,
        message: extractNodeText(newestAssistant.node),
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
      const el = getComposerInput();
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
        error: "ChatGPT composer not found",
      };
    }

    setComposerValue(composer, text);

    // Wait briefly for ProseMirror/React to enable the Send button.
    let sendBtn = null;
    for (let i = 0; i < 15; i += 1) {
      const candidate = getSendButton();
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
    const stopBtn = getStopButton();
    if (stopBtn && !stopBtn.disabled && stopBtn.offsetParent !== null) {
      stopBtn.click();
      scheduleEvaluation();
      return { ok: true, session_id: currentSessionId || "" };
    }

    const composer = getComposerInput();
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
    const newBtn = queryFirst(SELECTORS.newChatButton);
    if (newBtn && !newBtn.disabled) {
      newBtn.click();
      await sleep(300);
    } else if (location.pathname !== "/" && location.pathname !== "/dots") {
      location.assign("https://chatgpt.com/");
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
      const composer = getComposerInput();
      if (composer) {
        composer.focus();
      }
      return { ok: true, session_id: currentSessionId || extractSessionId() || "" };
    }
    if (cmd.action === "sync_quota") {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT does not expose quota telemetry",
      };
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: `Unsupported action: ${cmd.action}`,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "chatgpt.command") {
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
      attributeFilter: [
        "data-visible",
        "disabled",
        "data-dot-composer",
        "data-message-id",
        "data-message-author-role",
      ],
    });
  }

  hookHistory();
  startObserver();
  void evaluateState();
})();
