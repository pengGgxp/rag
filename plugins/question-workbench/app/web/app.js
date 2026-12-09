/* 题库工作台前端：原生 JavaScript，无第三方依赖。 */
(() => {
  "use strict";

  const API = "/api";
  const PAGE_SIZE = 20;
  /* 同一写操作重试时复用幂等键：预览网关会剥离浏览器来源头，
     响应丢失或重复提交只能靠 Idempotency-Key 去重。 */
  const pendingWrites = new Map();

  const state = {
    questions: [],
    total: 0,
    offset: 0,
    limit: PAGE_SIZE,
    query: "",
    difficulty: "",
    selected: new Set(),
    editingId: null,
    editingVersion: null,
    papers: [],
  };

  const $ = (id) => document.getElementById(id);

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  function newIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function idempotencyKey(scope, payload) {
    const fingerprint = scope + "\n" + JSON.stringify(payload === undefined ? null : payload);
    const pending = pendingWrites.get(scope);
    if (pending && pending.fingerprint === fingerprint) return pending.key;
    const record = { fingerprint, key: newIdempotencyKey() };
    pendingWrites.set(scope, record);
    return record.key;
  }

  function settleWrite(scope, key) {
    const pending = pendingWrites.get(scope);
    if (pending && pending.key === key) pendingWrites.delete(scope);
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = String(value);
      else if (key === "value") node.value = value;
      else if (key === "checked") node.checked = Boolean(value);
      else if (key === "hidden") node.hidden = Boolean(value);
      else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  async function api(path, options = {}) {
    const method = options.method || "GET";
    const headers = Object.assign({}, options.headers || {});
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    const init = { method, headers };
    if (options.body !== undefined && options.body !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response;
    // 写请求最多自动重试一次；幂等键保证响应丢失后重试也不会重复写入。
    const attempts = options.idempotencyKey ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        response = await fetch(API + path, init);
        break;
      } catch (error) {
        if (attempt + 1 >= attempts) {
          throw { code: "network_error", message: "无法连接题库服务，请确认服务仍在运行。" };
        }
        await sleep(150);
      }
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      throw { code: "bad_response", message: `服务返回了无法解析的响应（HTTP ${response.status}）。` };
    }
    if (!response.ok || !payload || payload.ok !== true) {
      const detail = payload && payload.error ? payload.error : {};
      throw {
        code: detail.code || "http_error",
        message: detail.message || `请求失败（HTTP ${response.status}）。`,
        details: detail.details || null,
        status: response.status,
      };
    }
    return payload.data;
  }

  let toastTimer = null;

  function showToast(message, isError = false) {
    const toast = $("toast");
    toast.textContent = message;
    toast.classList.toggle("error", Boolean(isError));
    toast.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, isError ? 5000 : 2800);
  }

  function setMessage(node, message, isError = false) {
    node.textContent = message || "";
    node.classList.toggle("error", Boolean(isError));
  }

  function formatTime(value) {
    if (!value) return "未知时间";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function difficultyText(value) {
    if (!Number.isInteger(value) || value < 1 || value > 5) return "";
    return "难度 " + "★".repeat(value);
  }

  async function refreshHealth() {
    try {
      const data = await api("/health");
      $("status-line").textContent =
        `已连接 · ${data.question_count} 道题 · ${data.paper_count} 份试卷`;
    } catch (error) {
      $("status-line").textContent = "连接失败：" + (error.message || "未知错误");
    }
  }

  function updateSelectedCount() {
    $("selected-count").textContent = `已选 ${state.selected.size} 题`;
  }

  function renderQuestions() {
    const list = $("question-list");
    list.replaceChildren();
    if (!state.questions.length) {
      const hint = state.query || state.difficulty
        ? "没有匹配的题目。可以调整关键词或难度后重新检索。"
        : "题库还是空的。点击“新建题目”录入第一道题。";
      list.append(el("li", { class: "empty", text: hint }));
    } else {
      for (const question of state.questions) {
        list.append(renderQuestionItem(question));
      }
    }

    const pages = Math.max(1, Math.ceil(state.total / state.limit));
    const current = Math.floor(state.offset / state.limit) + 1;
    $("pager").hidden = state.total <= state.limit;
    $("page-label").textContent = `第 ${current} / ${pages} 页`;
    $("prev-page").disabled = state.offset <= 0;
    $("next-page").disabled = state.offset + state.limit >= state.total;
    $("question-count").textContent = `${state.total} 题`;
  }

  function renderQuestionItem(question) {
    const checkbox = el("input", {
      type: "checkbox",
      "aria-label": `选择题目：${question.title || question.stem_excerpt}`,
      checked: state.selected.has(question.id),
      onchange: (event) => {
        if (event.target.checked) state.selected.add(question.id);
        else state.selected.delete(question.id);
        updateSelectedCount();
      },
    });

    const titleRow = el(
      "div",
      { class: "question-title-row" },
      el("span", { class: "question-title", text: question.title || "未命名题目" }),
      el("span", { class: "version-badge", text: `v${question.version}` }),
    );

    const meta = el("div", { class: "question-meta" });
    for (const tag of question.tags || []) {
      meta.append(el("span", { class: "tag", text: tag }));
    }
    const difficulty = difficultyText(question.difficulty);
    if (difficulty) meta.append(el("span", { text: difficulty }));
    if (question.source) meta.append(el("span", { text: `来源：${question.source}` }));

    const main = el(
      "div",
      { class: "question-main" },
      titleRow,
      el("p", { class: "question-excerpt", text: question.stem_excerpt || "（题干为空）" }),
      meta,
    );

    const actions = el(
      "div",
      { class: "question-actions" },
      el("button", {
        type: "button",
        class: "ghost",
        text: "编辑",
        onclick: () => openEditor(question.id),
      }),
      el("button", {
        type: "button",
        class: "ghost",
        text: "删除",
        onclick: () => deleteQuestion(question),
      }),
    );

    return el(
      "li",
      { class: "question-item", "data-id": question.id },
      el("div", { class: "question-select" }, checkbox),
      main,
      actions,
    );
  }

  async function loadQuestions(resetOffset = false) {
    if (resetOffset) state.offset = 0;
    setMessage($("list-message"), "正在加载题目…");
    const params = new URLSearchParams({
      limit: String(state.limit),
      offset: String(state.offset),
    });
    if (state.query) params.set("q", state.query);
    if (state.difficulty) params.set("difficulty", state.difficulty);
    try {
      const data = await api("/questions?" + params.toString());
      state.questions = data.items || [];
      state.total = data.total || 0;
      renderQuestions();
      setMessage($("list-message"), "");
    } catch (error) {
      state.questions = [];
      state.total = 0;
      renderQuestions();
      setMessage($("list-message"), error.message || "加载题目失败", true);
    }
  }

  async function loadPapers() {
    try {
      const data = await api("/papers?limit=50");
      state.papers = data.items || [];
      renderPapers();
    } catch (error) {
      setMessage($("paper-message"), error.message || "加载试卷失败", true);
    }
  }

  function renderPapers() {
    const list = $("paper-list");
    list.replaceChildren();
    if (!state.papers.length) {
      list.append(el("li", { class: "empty", text: "还没有生成试卷。" }));
      return;
    }
    for (const paper of state.papers) {
      const info = el(
        "div",
        { class: "paper-info" },
        el("div", { class: "paper-title", text: paper.title || "未命名试卷" }),
        el("div", {
          class: "paper-meta",
          text: `${paper.question_count} 道题 · ${formatTime(paper.created_at)}`,
        }),
      );
      const actions = el(
        "div",
        { class: "paper-actions" },
        el("button", {
          type: "button",
          text: "下载（含答案）",
          onclick: () => {
            window.location.assign(`/api/papers/${paper.id}/docx?answers=1`);
          },
        }),
        el("button", {
          type: "button",
          class: "ghost",
          text: "下载（不含答案）",
          onclick: () => {
            window.location.assign(`/api/papers/${paper.id}/docx?answers=0`);
          },
        }),
        el("button", {
          type: "button",
          class: "ghost",
          text: "查看快照",
          onclick: () => showPaper(paper.id),
        }),
      );
      list.append(el("li", { class: "paper-item" }, info, actions));
    }
  }

  async function showPaper(paperId) {
    try {
      const paper = await api(`/papers/${paperId}`);
      $("paper-dialog-title").textContent = paper.title || "试卷快照";
      $("paper-dialog-body").textContent = JSON.stringify(paper, null, 2);
      const dialog = $("paper-dialog");
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "open");
    } catch (error) {
      showToast(error.message || "读取试卷失败", true);
    }
  }

  function resetEditor() {
    state.editingId = null;
    state.editingVersion = null;
    $("editor-id").value = "";
    $("field-title").value = "";
    $("field-stem").value = "";
    $("field-answer").value = "";
    $("field-analysis").value = "";
    $("field-tags").value = "";
    $("field-difficulty").value = "";
    $("field-source").value = "";
    $("editor-heading").textContent = "新建题目";
    $("editor-version").hidden = true;
    $("editor-version").textContent = "";
    $("save-question-button").textContent = "保存";
    setMessage($("editor-message"), "");
  }

  async function openEditor(questionId) {
    resetEditor();
    const panel = $("editor-panel");
    panel.hidden = false;
    if (questionId) {
      try {
        const question = await api(`/questions/${questionId}`);
        state.editingId = question.id;
        state.editingVersion = question.version;
        $("editor-id").value = question.id;
        $("field-title").value = question.title || "";
        $("field-stem").value = question.stem || "";
        $("field-answer").value = question.answer || "";
        $("field-analysis").value = question.analysis || "";
        $("field-tags").value = (question.tags || []).join(",");
        $("field-difficulty").value = question.difficulty ? String(question.difficulty) : "";
        $("field-source").value = question.source || "";
        $("editor-heading").textContent = "编辑题目";
        $("editor-version").hidden = false;
        $("editor-version").textContent = `当前版本 v${question.version}`;
      } catch (error) {
        setMessage($("editor-message"), error.message || "读取题目失败", true);
      }
    }
    $("field-stem").focus();
    panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function closeEditor() {
    resetEditor();
    $("editor-panel").hidden = true;
  }

  function readEditorPayload() {
    const difficultyValue = $("field-difficulty").value;
    return {
      title: $("field-title").value.trim(),
      stem: $("field-stem").value.trim(),
      answer: $("field-answer").value.trim(),
      analysis: $("field-analysis").value.trim(),
      tags: $("field-tags")
        .value.split(/[,，、;；\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
      difficulty: difficultyValue ? Number(difficultyValue) : null,
      source: $("field-source").value.trim(),
    };
  }

  async function saveQuestion(event) {
    event.preventDefault();
    const payload = readEditorPayload();
    if (!payload.stem) {
      setMessage($("editor-message"), "题干不能为空。", true);
      $("field-stem").focus();
      return;
    }
    const button = $("save-question-button");
    button.disabled = true;
    setMessage($("editor-message"), "正在保存…");
    const wasEditing = Boolean(state.editingId);
    const body = wasEditing
      ? Object.assign({}, payload, { expected_version: state.editingVersion })
      : payload;
    const scope = wasEditing ? `question:update:${state.editingId}` : "question:create";
    const key = idempotencyKey(scope, body);
    try {
      if (wasEditing) {
        await api(`/questions/${state.editingId}`, { method: "PUT", body, idempotencyKey: key });
        settleWrite(scope, key);
        showToast("题目已更新。");
      } else {
        await api("/questions", { method: "POST", body, idempotencyKey: key });
        settleWrite(scope, key);
        showToast("题目已创建。");
      }
      closeEditor();
      await loadQuestions(!wasEditing);
      updateSelectedCount();
      await refreshHealth();
    } catch (error) {
      if (error.code === "version_conflict") {
        const current = error.details ? error.details.current_version : "未知";
        setMessage(
          $("editor-message"),
          `题目已被其他操作修改（当前版本 v${current}）。请关闭编辑后刷新列表再重试。`,
          true,
        );
      } else {
        setMessage($("editor-message"), error.message || "保存失败", true);
      }
    } finally {
      button.disabled = false;
    }
  }

  async function deleteQuestion(question) {
    const name = question.title || "未命名题目";
    if (!window.confirm(`确定删除题目「${name}」吗？已生成的试卷快照不会受到影响。`)) {
      return;
    }
    const version = question.version;
    const scope = `question:delete:${question.id}`;
    const key = idempotencyKey(scope, { id: question.id, expected_version: version });
    try {
      await api(`/questions/${question.id}?expected_version=${version}`, {
        method: "DELETE",
        idempotencyKey: key,
      });
      settleWrite(scope, key);
      state.selected.delete(question.id);
      updateSelectedCount();
      showToast("题目已删除。");
      await loadQuestions();
      await refreshHealth();
    } catch (error) {
      if (error.code === "version_conflict") {
        setMessage($("list-message"), "题目已被修改，列表已刷新，请重试。", true);
        await loadQuestions();
      } else {
        showToast(error.message || "删除失败", true);
      }
    }
  }

  async function createPaper(event) {
    event.preventDefault();
    const title = $("paper-title").value.trim();
    if (!title) {
      setMessage($("paper-message"), "请填写试卷标题。", true);
      $("paper-title").focus();
      return;
    }
    if (state.selected.size === 0) {
      setMessage($("paper-message"), "请先在左侧勾选至少一道题目。", true);
      return;
    }
    const instructions = $("paper-instructions").value.trim();
    const body = {
      title,
      instructions,
      question_ids: Array.from(state.selected),
    };
    const scope = "paper:create";
    const key = idempotencyKey(scope, body);
    try {
      const data = await api("/papers", {
        method: "POST",
        body,
        idempotencyKey: key,
      });
      settleWrite(scope, key);
      showToast(`已生成试卷「${data.paper.title}」。`);
      $("paper-title").value = "";
      $("paper-instructions").value = "";
      state.selected.clear();
      updateSelectedCount();
      setMessage($("paper-message"), "");
      await loadQuestions();
      await loadPapers();
      await refreshHealth();
    } catch (error) {
      setMessage($("paper-message"), error.message || "生成试卷失败", true);
    }
  }

  function clearSelection() {
    state.selected.clear();
    updateSelectedCount();
    renderQuestions();
  }

  async function refreshAll() {
    await Promise.all([refreshHealth(), loadQuestions(), loadPapers()]);
  }

  function bindEvents() {
    $("search-form").addEventListener("submit", (event) => {
      event.preventDefault();
      state.query = $("search-input").value.trim();
      state.difficulty = $("difficulty-filter").value;
      loadQuestions(true);
    });
    $("difficulty-filter").addEventListener("change", () => {
      state.difficulty = $("difficulty-filter").value;
      state.query = $("search-input").value.trim();
      loadQuestions(true);
    });
    $("new-question-button").addEventListener("click", () => openEditor(null));
    $("cancel-edit-button").addEventListener("click", closeEditor);
    $("editor-form").addEventListener("submit", saveQuestion);
    $("paper-form").addEventListener("submit", createPaper);
    $("clear-selection-button").addEventListener("click", clearSelection);
    $("refresh-button").addEventListener("click", refreshAll);
    $("prev-page").addEventListener("click", () => {
      state.offset = Math.max(0, state.offset - state.limit);
      loadQuestions();
    });
    $("next-page").addEventListener("click", () => {
      state.offset += state.limit;
      loadQuestions();
    });
    const dialog = $("paper-dialog");
    if (dialog) {
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close();
      });
    }
  }

  function init() {
    bindEvents();
    resetEditor();
    updateSelectedCount();
    refreshAll();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
