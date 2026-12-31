/* dirness web app — vanilla JS, no build step, no external resources. */
(function () {
  "use strict";

  const state = {
    token: localStorage.getItem("dirness_token") || "",
    view: "chat",
    sessions: [],
    currentSessionId: null,
    streaming: false,
    status: null,
    turnEnded: false,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTokenCount(tokens) {
    if (!isFinite(tokens) || tokens <= 0) return "0";
    if (tokens < 1000) return String(Math.round(tokens));
    if (tokens < 100000) return (tokens / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    if (tokens < 1000000) return Math.round(tokens / 1000) + "k";
    return (tokens / 1000000).toFixed(2).replace(/\.?0+$/, "") + "M";
  }

  function formatTps(outputTokens, generationMs) {
    if (!outputTokens || outputTokens <= 0 || !generationMs || generationMs <= 0) return null;
    const tps = outputTokens / (generationMs / 1000);
    return (tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)) + " tok/s";
  }

  function formatCacheHitRate(cacheReadTokens, inputTokens) {
    if (!cacheReadTokens || cacheReadTokens <= 0 || !inputTokens || inputTokens <= 0) return "0.0%";
    const pct = Math.min(100, (cacheReadTokens / inputTokens) * 100);
    return pct.toFixed(1) + "%";
  }

  function setTurnStatus(text, className) {
    const target = $("turn-status");
    if (!target) return;
    target.textContent = text || "";
    target.className = "turn-status" + (className ? " " + className : "");
  }

  function renderStatus() {
    const status = state.status;
    if (!status) return;
    $("brand-version").textContent = status.version || "";
    $("status-model").textContent = status.provider + "/" + status.model;
    const context = status.context || {
      usedTokens: 0,
      budgetTokens: status.budgetTokens,
      contextWindow: status.contextWindow,
    };
    $("status-context").textContent =
      "ctx " + formatTokenCount(context.usedTokens) + "/" + formatTokenCount(context.contextWindow) +
      " · auto " + formatTokenCount(context.budgetTokens);
    $("status-thinking").textContent = "think " + status.thinking;
    $("status-workspace").textContent = "dir " + status.workspace;
    $("status-workspace").title = status.workspace;
    $("status-session").textContent = "session " + (status.sessionId || "new");
    const yolo = $("status-yolo");
    if (status.yolo) yolo.classList.remove("hidden");
    else yolo.classList.add("hidden");
  }

  async function loadStatus(sessionId) {
    try {
      const query = sessionId ? "?session=" + encodeURIComponent(sessionId) : "";
      state.status = await api("/api/status" + query);
      renderStatus();
    } catch (error) {
      if (error.message !== "unauthorized") $("status-model").textContent = "status unavailable";
    }
  }

  function applyTurnEnd(context, usage, generationMs) {
    if (context && state.status) {
      state.status.context = context;
      state.status.contextWindow = context.contextWindow;
      state.status.budgetTokens = context.budgetTokens;
      renderStatus();
    }
    if (usage) {
      const tps = formatTps(usage.outputTokens, generationMs);
      const cacheHit = formatCacheHitRate(usage.cacheReadTokens, usage.inputTokens);
      setTurnStatus(
        "tokens " + usage.inputTokens + " in / " + usage.outputTokens + " out" +
          (tps ? " · " + tps : "") + " · cache hit " + cacheHit,
        "",
      );
    }
  }

  function showError(target, message) {
    target.textContent = message;
  }

  async function api(path, options) {
    const opts = Object.assign({}, options || {});
    const headers = Object.assign({}, opts.headers || {});
    if (state.token) headers.Authorization = "Bearer " + state.token;
    if (opts.body && !headers["content-type"]) headers["content-type"] = "application/json";
    opts.headers = headers;
    const response = await fetch(path, opts);
    if (response.status === 401) {
      showAuth(true);
      throw new Error("unauthorized");
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      payload = null;
    }
    if (!response.ok) {
      const message = payload && payload.error ? payload.error : "HTTP " + response.status;
      throw new Error(message);
    }
    return payload;
  }

  function showAuth(visible) {
    const auth = $("auth");
    if (visible) auth.classList.remove("hidden");
    else auth.classList.add("hidden");
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll(".view").forEach(function (section) {
      section.classList.remove("active");
    });
    const target = $("view-" + view);
    if (target) target.classList.add("active");
    document.querySelectorAll("#tabs .tab").forEach(function (tab) {
      tab.classList.toggle("active", tab.dataset.view === view);
    });
    if (!state.token) {
      showAuth(true);
      return;
    }
    showAuth(false);
    if (view === "chat") {
      loadSessions();
      loadStatus(state.currentSessionId);
    } else if (view === "sessions") loadSessions();
    else if (view === "skills") loadSkills();
    else if (view === "memory") loadMemory();
    else if (view === "usage") loadUsage();
  }

  // ------------------------------------------------------------------ chat

  async function loadSessions() {
    try {
      const payload = await api("/api/sessions");
      state.sessions = payload.sessions || [];
      renderSessionPicker();
      renderSessionsList();
      if (!state.currentSessionId) {
        const bound = state.sessions.find(function (session) {
          return Array.isArray(session.bindings) && session.bindings.indexOf("web:main") >= 0;
        });
        if (bound) {
          state.currentSessionId = bound.id;
          renderSessionPicker();
          loadMessages(bound.id);
        }
      }
    } catch (error) {
      if (error.message !== "unauthorized") showError($("auth-error"), error.message);
    }
  }

  function renderSessionPicker() {
    const select = $("chat-session");
    select.textContent = "";
    const options = state.sessions.slice();
    const known = options.some(function (session) {
      return session.id === state.currentSessionId;
    });
    if (state.currentSessionId && !known) {
      const option = el("option", null, state.currentSessionId);
      option.value = state.currentSessionId;
      select.appendChild(option);
    }
    options.forEach(function (session) {
      const label = (session.title && session.title !== "" ? session.title : "(untitled)") +
        " · " + session.source + " · " + session.id.slice(0, 10);
      const option = el("option", null, label);
      option.value = session.id;
      select.appendChild(option);
    });
    if (state.currentSessionId) select.value = state.currentSessionId;
  }

  function renderSessionsList() {
    const list = $("sessions-list");
    list.textContent = "";
    if (state.sessions.length === 0) {
      list.appendChild(el("li", "muted", "no sessions"));
      return;
    }
    state.sessions.forEach(function (session) {
      const item = el("li", "row");
      const info = el("div", "row-main");
      info.appendChild(el("strong", null, session.title && session.title !== "" ? session.title : "(untitled)"));
      const meta = el(
        "div",
        "muted small",
        session.source + " · " + session.kind + " · " + session.messageCount + " messages · " +
          (session.bindings && session.bindings.length > 0 ? session.bindings.join(", ") : "no binding"),
      );
      info.appendChild(meta);
      item.appendChild(info);
      const actions = el("div", "row-actions");
      const open = el("button", null, "Open");
      open.addEventListener("click", function () {
        state.currentSessionId = session.id;
        setView("chat");
        loadMessages(session.id);
      });
      const del = el("button", "danger", "Delete");
      del.addEventListener("click", async function () {
        try {
          await api("/api/sessions/" + encodeURIComponent(session.id), { method: "DELETE" });
          if (state.currentSessionId === session.id) state.currentSessionId = null;
          await loadSessions();
        } catch (error) {
          alert(error.message);
        }
      });
      actions.appendChild(open);
      actions.appendChild(del);
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function renderMessage(message) {
    if (message.role === "user") {
      const bubble = el("div", "msg user");
      bubble.appendChild(el("div", "msg-role", "you"));
      bubble.appendChild(el("div", "msg-body", message.text || ""));
      return bubble;
    }
    if (message.role === "assistant") {
      const bubble = el("div", "msg assistant");
      bubble.appendChild(el("div", "msg-role", "dirness"));
      if (message.text) bubble.appendChild(el("div", "msg-body", message.text));
      (message.toolCalls || []).forEach(function (call) {
        bubble.appendChild(el("div", "tool-line", "[tool] " + call.name + " " + JSON.stringify(call.arguments || {})));
      });
      return bubble;
    }
    const line = el("div", "msg tool");
    line.appendChild(el("div", "tool-line", "[tool result] " + message.toolName + (message.isError ? " (error)" : "")));
    const body = el("div", "msg-body", String(message.content || "").slice(0, 4000));
    line.appendChild(body);
    return line;
  }

  async function loadMessages(sessionId) {
    const box = $("messages");
    box.textContent = "";
    if (!sessionId) return;
    loadStatus(sessionId);
    try {
      const payload = await api("/api/sessions/" + encodeURIComponent(sessionId));
      state.currentSessionId = sessionId;
      $("chat-session").value = sessionId;
      if (payload.compaction) {
        box.appendChild(el("div", "notice", "history compacted: " + String(payload.compaction.summary || "").slice(0, 300)));
      }
      (payload.messages || []).forEach(function (message) {
        box.appendChild(renderMessage(message));
      });
      box.scrollTop = box.scrollHeight;
    } catch (error) {
      if (error.message !== "unauthorized") box.appendChild(el("div", "error", error.message));
    }
  }

  function addToolLine(tool, args) {
    const box = $("messages");
    const line = el("div", "tool-line", "[tool] " + tool + " " + JSON.stringify(args || {}));
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
    return line;
  }

  function renderApprovalCard(event) {
    const box = $("messages");
    const card = el("div", "approval");
    card.appendChild(el(
      "div",
      "approval-title",
      "approval needed: " + event.tool + (event.label ? " (" + event.label + ")" : ""),
    ));
    if (event.queued && event.queued > 0) card.appendChild(el("div", "muted small", "queued: " + event.queued));
    if (event.scope) card.appendChild(el("div", "approval-scope", "dir: " + event.scope));
    card.appendChild(el("pre", "approval-args", JSON.stringify(event.args || {}, null, 2)));
    const actions = el("div", "approval-actions");
    let done = false;
    ["allow_once", "always", "deny"].forEach(function (decision) {
      const label = decision === "allow_once" ? "Allow once" : decision === "always" ? "Always allow" : "Deny";
      const button = el("button", decision === "deny" ? "danger" : null, label);
      button.addEventListener("click", async function () {
        if (done) return;
        done = true;
        actions.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
        try {
          await api("/api/approvals/" + encodeURIComponent(event.approvalId), {
            method: "POST",
            body: JSON.stringify({ decision: decision }),
          });
          card.appendChild(el("div", "muted small", "decision: " + decision));
        } catch (error) {
          done = false;
          actions.querySelectorAll("button").forEach(function (b) { b.disabled = false; });
          card.appendChild(el("div", "error", error.message));
        }
      });
      actions.appendChild(button);
    });
    card.appendChild(actions);
    box.appendChild(card);
    box.scrollTop = box.scrollHeight;
  }

  function handleStreamEvent(event, assistantBody, toolLines) {
    const box = $("messages");
    if (event.type === "turn_start") {
      state.currentSessionId = event.sessionId;
      loadStatus(event.sessionId);
      setTurnStatus("turn active…", "active");
    } else if (event.type === "text_delta") {
      assistantBody.append(event.delta);
      box.scrollTop = box.scrollHeight;
    } else if (event.type === "tool_start") {
      const line = addToolLine(event.tool, event.args);
      toolLines.set(event.toolCallId, line);
    } else if (event.type === "tool_end") {
      const line = toolLines.get(event.toolCallId);
      if (line && event.isError) line.classList.add("failed");
    } else if (event.type === "approval_request") {
      if (assistantBody.textContent !== "") assistantBody.append("\n");
      renderApprovalCard(event);
    } else if (event.type === "error") {
      box.appendChild(el("div", "error", event.message));
    } else if (event.type === "turn_end") {
      state.turnEnded = true;
      applyTurnEnd(event.context, event.usage, event.generationMs);
      if (event.stopReason === "error" || event.stopReason === "aborted") {
        box.appendChild(el("div", "notice", "turn ended: " + event.stopReason));
      }
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    if (state.streaming) return;
    const input = $("chat-input");
    const text = input.value.trim();
    if (text === "") return;
    input.value = "";
    const box = $("messages");
    const userBubble = el("div", "msg user");
    userBubble.appendChild(el("div", "msg-role", "you"));
    userBubble.appendChild(el("div", "msg-body", text));
    box.appendChild(userBubble);

    const assistant = el("div", "msg assistant");
    assistant.appendChild(el("div", "msg-role", "dirness"));
    const assistantBody = el("div", "msg-body", "");
    assistant.appendChild(assistantBody);
    box.appendChild(assistant);
    box.scrollTop = box.scrollHeight;

    state.streaming = true;
    state.turnEnded = false;
    $("send-button").disabled = true;
    setTurnStatus("turn active…", "active");
    const toolLines = new Map();
    try {
      const body = { text: text };
      if (state.currentSessionId) body.sessionId = state.currentSessionId;
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + state.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        showAuth(true);
        throw new Error("unauthorized");
      }
      if (!response.ok) {
        let detail = "HTTP " + response.status;
        try {
          const payload = await response.json();
          if (payload && payload.error) detail = payload.error;
        } catch (error) { /* ignore */ }
        throw new Error(detail);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim() === "") continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch (error) {
            continue;
          }
          handleStreamEvent(parsed, assistantBody, toolLines);
        }
      }
    } catch (error) {
      if (error.message !== "unauthorized") assistant.appendChild(el("div", "error", error.message));
    } finally {
      state.streaming = false;
      $("send-button").disabled = false;
      if (!state.turnEnded) setTurnStatus("", "");
      loadStatus(state.currentSessionId);
      loadSessions();
    }
  }

  async function newSession() {
    try {
      const payload = await api("/api/sessions/new", { method: "POST", body: "{}" });
      state.currentSessionId = payload.sessionId;
      $("messages").textContent = "";
      setTurnStatus("", "");
      await loadStatus(payload.sessionId);
      await loadSessions();
    } catch (error) {
      if (error.message !== "unauthorized") alert(error.message);
    }
  }

  // ---------------------------------------------------------------- skills

  async function loadSkills() {
    try {
      const payload = await api("/api/skills");
      const list = $("skills-list");
      list.textContent = "";
      const skills = payload.skills || [];
      if (skills.length === 0) {
        list.appendChild(el("li", "muted", "no skills"));
        return;
      }
      skills.forEach(function (skill) {
        const item = el("li", "row clickable");
        const main = el("div", "row-main");
        main.appendChild(el("strong", null, skill.name));
        main.appendChild(el("div", "muted small", skill.description));
        main.appendChild(el(
          "div",
          "muted small",
          "uses " + skill.useCount + " · patches " + skill.patchCount +
            (skill.lastUsedAt ? " · last " + new Date(skill.lastUsedAt).toLocaleString() : ""),
        ));
        item.appendChild(main);
        item.addEventListener("click", function () { loadSkill(skill.name); });
        list.appendChild(item);
      });
    } catch (error) {
      if (error.message !== "unauthorized") alert(error.message);
    }
  }

  async function loadSkill(name) {
    const viewer = $("skill-viewer");
    viewer.textContent = "";
    try {
      const payload = await api("/api/skills/" + encodeURIComponent(name));
      viewer.appendChild(el("h3", null, payload.name));
      viewer.appendChild(el("pre", "code", payload.body));
      if (payload.files && payload.files.length > 0) {
        viewer.appendChild(el("h4", null, "supporting files"));
        const list = el("ul", "list");
        payload.files.forEach(function (file) { list.appendChild(el("li", "muted small", file)); });
        viewer.appendChild(list);
      }
    } catch (error) {
      if (error.message !== "unauthorized") viewer.appendChild(el("div", "error", error.message));
    }
  }

  // ---------------------------------------------------------------- memory

  async function loadMemory() {
    const container = $("memory-view");
    container.textContent = "";
    try {
      const payload = await api("/api/memory");
      [["MEMORY.md", payload.memory], ["USER.md", payload.user]].forEach(function (pair) {
        const title = pair[0];
        const info = pair[1];
        const block = el("div", "memory-block");
        block.appendChild(el("h3", null, title + " (" + info.size + "/" + info.cap + " chars)"));
        block.appendChild(el("pre", "code", info.content && info.content !== "" ? info.content : "(empty)"));
        container.appendChild(block);
      });
    } catch (error) {
      if (error.message !== "unauthorized") container.appendChild(el("div", "error", error.message));
    }
  }

  // ----------------------------------------------------------------- usage

  function tokenTable(title, rows, keyName) {
    const block = el("div", "usage-block");
    block.appendChild(el("h3", null, title));
    const table = el("table");
    const head = el("tr");
    [keyName, "input", "output", "cache read", "cache write", "turns"].forEach(function (label) {
      head.appendChild(el("th", null, label));
    });
    table.appendChild(head);
    rows.forEach(function (row) {
      const tr = el("tr");
      const key = keyName === "day" ? row.day : row.model;
      [key, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.turns].forEach(function (value) {
        tr.appendChild(el("td", null, value));
      });
      table.appendChild(tr);
    });
    block.appendChild(table);
    return block;
  }

  async function loadUsage() {
    const container = $("usage-view");
    container.textContent = "";
    const range = $("usage-range").value;
    try {
      const payload = await api("/api/usage?range=" + encodeURIComponent(range));
      const totals = payload.totals;
      container.appendChild(el("p", "muted", "range: " + payload.range));
      container.appendChild(el(
        "p",
        "totals",
        "totals — input " + totals.inputTokens + " · output " + totals.outputTokens +
          " · cache read " + totals.cacheReadTokens + " · cache write " + totals.cacheWriteTokens +
          " · turns " + totals.turns,
      ));
      container.appendChild(tokenTable("by day", payload.byDay || [], "day"));
      container.appendChild(tokenTable("by model", payload.byModel || [], "model"));
    } catch (error) {
      if (error.message !== "unauthorized") container.appendChild(el("div", "error", error.message));
    }
  }

  // ------------------------------------------------------------------- init

  function init() {
    document.querySelectorAll("#tabs .tab").forEach(function (tab) {
      tab.addEventListener("click", function () { setView(tab.dataset.view); });
    });
    $("token-button").addEventListener("click", function () { showAuth($("auth").classList.contains("hidden")); });
    $("auth-form").addEventListener("submit", function (event) {
      event.preventDefault();
      state.token = $("auth-input").value.trim();
      localStorage.setItem("dirness_token", state.token);
      $("auth-error").textContent = "";
      setView(state.view);
    });
    $("chat-form").addEventListener("submit", sendChat);
    $("new-session").addEventListener("click", newSession);
    $("chat-session").addEventListener("change", function (event) {
      state.currentSessionId = event.target.value || null;
      loadMessages(state.currentSessionId);
    });
    $("usage-range").addEventListener("change", loadUsage);
    if (!state.token) showAuth(true);
    else setView("chat");
  }

  document.addEventListener("DOMContentLoaded", init);
})();
