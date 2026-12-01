// Web AI Assistant — side panel logic.
// Talks to the Mistral La Plateforme chat-completions endpoint.
// The API key lives in chrome.storage.local (never hardcoded).

const API_URL = "https://api.mistral.ai/v1/chat/completions";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const STT_API_URL = "https://api.mistral.ai/v1/audio/transcriptions";
const STT_MODEL = "voxtral-mini-latest";
const MODEL_LABELS = {
  "mistral-small-latest": "Mistral Small 4",
  "mistral-medium-latest": "Mistral Medium 3.5",
  "mistral-large-4-0": "Mistral Large 4",
  "zai-glm-5-3": "GLM 5.3",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
};

// Gemini models are served by the Google AI Studio (generativelanguage) API
// and authenticated with their own API key, not the Mistral one.
function isGeminiModel(model) {
  return model === "gemini-4-hydrogen";
}

// Conversation history (kept in memory, scoped to the side-panel session).
let history = []; // messages of the currently open conversation: [{role, content, reasoning?}]
let apiKey = ""; // Mistral La Plateforme key
let geminiApiKey = ""; // Google AI Studio key
let currentModel = "mistral-small-latest";
let reasoningEnabled = false; // selects the reasoning_effort value (see reasoningEffortFor)
let inFlight = false;
let lastContext = null; // { url, title, text }
let currentSelection = ""; // live text selection from the active tab
let selectionPollTimer = null;

// Persisted conversations (mirrors chrome.storage.local "conversations").
// Array of { id, title, model, createdAt, updatedAt, messages: [{role, content}] }
let conversations = [];
let currentConvId = null; // null when the current view is a fresh, unsaved chat

const MAX_CONVERSATIONS = 200;

// ---- Speech-to-Text state ----
let currentMode = "chat"; // "chat" | "stt"
let diarizeEnabled = false;
let transcribeLanguage = ""; // "" = auto-detect
let isRecording = false;
let mediaRecorder = null;
let audioStream = null;
let audioContext = null; // routes tab audio back to the user's speakers
let recordedChunks = [];
let recordStartTime = 0;
let recordTimerInterval = null;
const MAX_RECORD_SECONDS = 3 * 3600; // Voxtral limit: 3 hours

// ---- STT history state ----
// Array of { id, title, createdAt, duration, language, diarized, text, segments }
let transcriptions = [];
let currentTranscriptionId = null;
const MAX_TRANSCRIPTIONS = 200;

// ---- Notebook mode state ----
// notebookState mirrors what extractNotebook() returns from the active tab:
// { platform, title, url, cells: [{ index, type, source, output, active, included }] }
let notebookState = null;
let notebookOutputsEnabled = true; // include cell outputs in the context sent to the model
let notebookScope = "all"; // "all" = whole notebook, "active" = active cell only

// ---- DOM ----
const chatEl = document.getElementById("chat");
const promptInput = document.getElementById("promptInput");
const sendBtn = document.getElementById("sendBtn");
const modelSelect = document.getElementById("modelSelect");
const reasoningToggle = document.getElementById("reasoningToggle");
const reasoningToggleWrap = document.getElementById("reasoningToggleWrap");
const settingsBtn = document.getElementById("settingsBtn");
const newChatBtn = document.getElementById("newChatBtn");
const historyBtn = document.getElementById("historyBtn");

const keyDialog = document.getElementById("keyDialog");
const apiKeyInput = document.getElementById("apiKeyInput");
const keyError = document.getElementById("keyError");
const keySave = document.getElementById("keySave");
const keyCancel = document.getElementById("keyCancel");

const geminiKeyDialog = document.getElementById("geminiKeyDialog");
const geminiKeyInput = document.getElementById("geminiKeyInput");
const geminiKeyError = document.getElementById("geminiKeyError");
const geminiKeySave = document.getElementById("geminiKeySave");
const geminiKeyCancel = document.getElementById("geminiKeyCancel");

// Settings dropdown menus (chat topbar + stt topbar).
// sttSettingsBtn is declared further below, so resolve it by id here.
const settingsBtns = [
  { btn: settingsBtn, menu: document.getElementById("settingsMenu") },
  { btn: document.getElementById("sttSettingsBtn"), menu: document.getElementById("sttSettingsMenu") },
];

const historyPanel = document.getElementById("historyPanel");
const historyList = document.getElementById("historyList");
const historyClose = document.getElementById("historyClose");
const historyClear = document.getElementById("historyClear");

const selectionBox = document.getElementById("selectionBox");
const selectionTextEl = document.getElementById("selectionText");
const selectionClear = document.getElementById("selectionClear");

// ---- STT DOM ----
const modeBtns = document.querySelectorAll(".mode-btn");
const chatActions = document.getElementById("chatActions");
const sttActions = document.getElementById("sttActions");
const chatControls = document.getElementById("chatControls");
const sttControls = document.getElementById("sttControls");
const sttArea = document.getElementById("sttArea");
const chatComposer = document.getElementById("chatComposer");
const sttComposer = document.getElementById("sttComposer");
const diarizeToggle = document.getElementById("diarizeToggle");
const diarizeToggleWrap = document.getElementById("diarizeToggleWrap");
const langSelect = document.getElementById("langSelect");
const recordBtn = document.getElementById("recordBtn");
const stopRecordBtn = document.getElementById("stopRecordBtn");
const recordTimer = document.getElementById("recordTimer");
const newTranscriptionBtn = document.getElementById("newTranscriptionBtn");
const sttHistoryBtn = document.getElementById("sttHistoryBtn");
const sttSettingsBtn = document.getElementById("sttSettingsBtn");
const sttHistoryPanel = document.getElementById("sttHistoryPanel");
const sttHistoryList = document.getElementById("sttHistoryList");
const sttHistoryClose = document.getElementById("sttHistoryClose");
const sttHistoryClear = document.getElementById("sttHistoryClear");

// ---- Notebook DOM ----
const notebookControls = document.getElementById("notebookControls");
const notebookPanel = document.getElementById("notebookPanel");
const notebookCellsSummary = document.getElementById("notebookCellsSummary");
const notebookCellsList = document.getElementById("notebookCellsList");
const nbCheckAll = document.getElementById("nbCheckAll");
const nbUncheckAll = document.getElementById("nbUncheckAll");
const nbCheckedCount = document.getElementById("nbCheckedCount");
const notebookOutputsToggle = document.getElementById("notebookOutputsToggle");
const notebookScopeSelect = document.getElementById("notebookScopeSelect");
const notebookRefreshBtn = document.getElementById("notebookRefreshBtn");

// ---- Helpers ----
function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---- Markdown rendering ----
// Minimal, dependency-free Markdown -> HTML for assistant answers. HTML is
// escaped everywhere before any markup is applied, so model output cannot
// inject tags/scripts. Only http(s) links are turned into <a> (javascript:
// and other schemes stay as raw text). Inline code and fenced code blocks are
// extracted first so their contents are never reformatted.
function mdInline(raw, inlineCodes) {
  let s = escapeHtml(raw);
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    const idx = inlineCodes.length;
    // GFM table cells: an escaped pipe keeps its cell intact and displays bare.
    inlineCodes.push('<code class="md-inline-code">' + c.replace(/\\\|/g, "&#124;") + "</code>");
    return "\u0000I" + idx + "\u0000";
  });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  s = s.replace(/(^|[^\w])_([^_\n]+)_([^\w]|$)/g, "$1<em>$2</em>$3");
  return s;
}

// ---- Markdown tables ----
// Split a "|"-delimited row into trimmed cells. Leading/trailing pipes are
// optional; escaped pipes (\|) stay inside their cell.
function splitTableRow(line) {
  let s = line.trim().replace(/\\\|/g, "&#124;");
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isSeparatorRow(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

// Parse a GFM table: rows[0] is the header, rows[1] the separator row
// (e.g. |---|:--:|---:|), the rest are body rows. Cell content goes through
// mdInline first (which extracts inline code, so pipes inside `...` do not
// split cells) and is escaped exactly like the rest of the output. Rows with
// fewer cells than the header are padded; extra cells are ignored, per GFM.
function parseMdTable(rows, inlineCodes) {
  const aligns = splitTableRow(rows[1]).map((c) => {
    if (/^:-+:$/.test(c)) return "center";
    if (/^-+:$/.test(c)) return "right";
    if (/^:-+$/.test(c)) return "left";
    return null;
  });
  const headCells = splitTableRow(mdInline(rows[0], inlineCodes));
  const nCols = headCells.length;
  const alignAttr = (idx) =>
    aligns[idx] ? ' style="text-align: ' + aligns[idx] + ';"' : "";
  let out = '<table class="md-table"><thead><tr>';
  headCells.forEach((c, idx) => { out += "<th" + alignAttr(idx) + ">" + c + "</th>"; });
  out += "</tr></thead><tbody>";
  for (let r = 2; r < rows.length; r++) {
    const cells = splitTableRow(mdInline(rows[r], inlineCodes));
    while (cells.length < nCols) cells.push("");
    if (!cells.slice(0, nCols).some((c) => c !== "")) continue;
    out += "<tr>";
    for (let idx = 0; idx < nCols; idx++) {
      out += "<td" + alignAttr(idx) + ">" + cells[idx] + "</td>";
    }
    out += "</tr>";
  }
  return out + "</tbody></table>";
}

// ---- LaTeX math rendering ----
// Math is extracted from the raw text *before* inline Markdown runs (so `*`,
// `_`, `|` inside formulas are never reformatted) and rendered with the
// bundled KaTeX (vendor/katex). Falls back to escaped raw delimiters when
// KaTeX is unavailable.
function renderMath(tex, displayMode) {
  if (typeof katex !== "undefined" && katex.renderToString) {
    try {
      return katex.renderToString(tex, {
        displayMode: displayMode,
        throwOnError: false,
        strict: false,
      });
    } catch (e) {
      // fall through to the raw-text fallback below
    }
  }
  const delim = displayMode ? "$$" : "$";
  return '<span class="math-raw">' + escapeHtml(delim + tex + delim) + "</span>";
}

function renderMarkdown(text) {
  const codeBlocks = [];
  const inlineCodes = [];
  const mathExprs = []; // { tex, display }

  // Fenced code blocks: extract on raw text, store already-escaped HTML.
  let src = text.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const langTrim = lang.trim();
    codeBlocks.push(
      '<pre class="md-code"><code' +
      (langTrim ? ' class="md-lang-' + escapeHtml(langTrim) + '"' : "") +
      ">" + escapeHtml(code.replace(/\n$/, "")) + "</code></pre>"
    );
    return "\u0000B" + idx + "\u0000";
  });

  // LaTeX math: extract next, on raw text, so code blocks above stay code.
  // Display delimiters first ($$...$$, \[...\]), then inline \(...\) and $...$.
  // A "$" followed or preceded by whitespace is currency, not a delimiter.
  const pushMath = (tex, display, tag) => {
    const idx = mathExprs.length;
    mathExprs.push({ tex: tex, display: display });
    return "\u0000" + tag + idx + "\u0000";
  };
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => pushMath(tex, true, "M"));
  src = src.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => pushMath(tex, true, "M"));
  src = src.replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => pushMath(tex, false, "m"));
  src = src.replace(/\$(?!\s)([^$\n]*[^\s$])\$/g, (_, tex) => pushMath(tex, false, "m"));

  // Block detection runs on raw lines (so '>' blockquotes aren't hidden by
  // escaping); inline content is escaped inside mdInline.
  const lines = src.split("\n");
  const html = [];
  let i = 0;
  let inList = false;
  let listType = null;
  let inQuote = false;
  const closeList = () => { if (inList) { html.push("</" + listType + ">"); inList = false; listType = null; } };
  const closeQuote = () => { if (inQuote) { html.push("</blockquote>"); inQuote = false; } };

  while (i < lines.length) {
    const line = lines[i];

    if (/^\u0000[BM]\d+\u0000$/.test(line.trim())) {
      closeList(); closeQuote();
      html.push(line.trim());
      i++; continue;
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList(); closeQuote();
      const lvl = h[1].length;
      html.push('<h' + lvl + ' class="md-h md-h' + lvl + '">' + mdInline(h[2], inlineCodes) + "</h" + lvl + ">");
      i++; continue;
    }

    const q = line.match(/^>\s?(.*)$/);
    if (q) {
      closeList();
      if (!inQuote) { html.push('<blockquote class="md-quote">'); inQuote = true; }
      html.push(mdInline(q[1], inlineCodes) + "<br>");
      i++; continue;
    }
    closeQuote();

    const ul = line.match(/^[-*]\s+(.*)$/);
    if (ul) {
      if (!inList || listType !== "ul") { closeList(); html.push('<ul class="md-ul">'); inList = true; listType = "ul"; }
      html.push("<li>" + mdInline(ul[1], inlineCodes) + "</li>");
      i++; continue;
    }

    const ol = line.match(/^(\d+)\.\s+(.*)$/);
    if (ol) {
      // A blank line closes the list, so a "2." after a paragraph would
      // otherwise restart browser numbering at 1. Honor the model's literal
      // number via the start attribute (matches GFM loose-list behavior).
      if (!inList || listType !== "ol") {
        closeList();
        const startAttr = +ol[1] > 1 ? ` start="${+ol[1]}"` : "";
        html.push(`<ol class="md-ol"${startAttr}>`);
        inList = true; listType = "ol";
      }
      html.push("<li>" + mdInline(ol[2], inlineCodes) + "</li>");
      i++; continue;
    }

    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList(); closeQuote();
      html.push('<hr class="md-hr">');
      i++; continue;
    }

    // GFM table: "|"-delimited header row followed by a separator row of
    // dashes (with optional ":" alignment markers).
    if (/^\s*\|/.test(line) && i + 1 < lines.length && isSeparatorRow(lines[i + 1])) {
      closeList(); closeQuote();
      const rows = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(lines[i]); i++; }
      html.push(parseMdTable(rows, inlineCodes));
      continue;
    }

    if (line.trim() === "") { closeList(); closeQuote(); i++; continue; }

    // Paragraph: stop at any block start, but only at a *valid* table start
    // (a lone "|"-line, e.g. mid-stream, is plain text and must be consumed).
    const isTableStart = (j) =>
      /^\s*\|/.test(lines[j]) && j + 1 < lines.length && isSeparatorRow(lines[j + 1]);
    closeList(); closeQuote();
    const para = [];
    while (i < lines.length && lines[i].trim() !== "" &&
      !/^(#{1,6})\s/.test(lines[i]) && !/^[-*]\s/.test(lines[i]) &&
      !/^\d+\.\s/.test(lines[i]) && !/^>\s?/.test(lines[i]) &&
      !isTableStart(i) &&
      !/^\u0000[BM]\d+\u0000$/.test(lines[i].trim()) && !/^(-{3,}|\*{3,})\s*$/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) {
      // Soft line breaks within a paragraph become <br>.
      const joined = para.join("\u0000N\u0000");
      html.push('<p class="md-p">' + mdInline(joined, inlineCodes).replace(/\u0000N\u0000/g, "<br>") + "</p>");
    }
  }
  closeList(); closeQuote();

  let out = html.join("\n");
  out = out.replace(/\u0000I(\d+)\u0000/g, (_, n) => inlineCodes[+n]);
  out = out.replace(/\u0000M(\d+)\u0000/g, (_, n) =>
    '<span class="math-display">' + renderMath(mathExprs[+n].tex, true) + "</span>");
  out = out.replace(/\u0000m(\d+)\u0000/g, (_, n) =>
    '<span class="math-inline">' + renderMath(mathExprs[+n].tex, false) + "</span>");
  out = out.replace(/\u0000B(\d+)\u0000/g, (_, n) => codeBlocks[+n]);
  return out;
}

// User bubble. When the question carries a page selection, show a truncated
// excerpt below it; the full excerpt is sent to the model by buildMessages.
const USER_MSG_SELECTION_PREVIEW = 200;
function addUserMsg(text, selection) {
  const div = document.createElement("div");
  div.className = "msg user";
  div.textContent = text;
  if (selection) {
    const ex = document.createElement("div");
    ex.className = "msg-selection";
    ex.textContent = selection.length > USER_MSG_SELECTION_PREVIEW
      ? selection.slice(0, USER_MSG_SELECTION_PREVIEW) + "…"
      : selection;
    div.appendChild(ex);
  }
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

// Render an assistant bubble, optionally with a collapsible reasoning trace
// shown above the final answer. Returns { root, thinkingEl, answerEl } so the
// streaming path can fill it in incrementally.
function addAssistantBubble(reasoning = "", answer = "") {
  const div = document.createElement("div");
  div.className = "msg ai";

  const thinkingEl = document.createElement("details");
  thinkingEl.className = "thinking-block";
  const summary = document.createElement("summary");
  summary.textContent = "Réflexion";
  const thinkingContent = document.createElement("div");
  thinkingContent.className = "thinking-content";
  thinkingEl.appendChild(summary);
  thinkingEl.appendChild(thinkingContent);
  if (reasoning) {
    thinkingContent.textContent = reasoning;
    thinkingEl.open = false;
  } else {
    thinkingEl.hidden = true;
  }

  const answerEl = document.createElement("div");
  answerEl.className = "answer-content";
  if (answer) answerEl.innerHTML = renderMarkdown(answer);

  div.appendChild(thinkingEl);
  div.appendChild(answerEl);
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return { root: div, thinkingEl, thinkingContent, answerEl };
}

function addSystem(text) {
  const div = document.createElement("div");
  div.className = "msg system";
  div.textContent = text;
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function addError(text) {
  const div = document.createElement("div");
  div.className = "msg error";
  div.textContent = text;
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function addContextChip(label) {
  const div = document.createElement("div");
  div.className = "context-chip";
  // Inline SVG instead of the 📄 emoji, which renders as a missing-glyph box
  // ("_") in the side panel's font. The SVG is styled via .context-chip svg.
  div.innerHTML =
    '<svg class="chip-icon" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">' +
    '<path fill="currentColor" d="M6 2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm7 1.5L18.5 9H13zM8 13h8v1.5H8zm0 3.5h8V18H8z"/>' +
    '</svg>';
  const span = document.createElement("span");
  span.textContent = label;
  div.appendChild(span);
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function setBusy(busy) {
  inFlight = busy;
  sendBtn.disabled = busy;
  promptInput.disabled = false;
}

// ---- Storage ----
async function loadSettings() {
  const data = await chrome.storage.local.get([
    "mistralApiKey", "geminiApiKey", "mistralModel", "mistralReasoning",
    "mistralDiarize", "mistralSTTLang", "mistralMode",
    "mistralNotebookOutputs", "mistralNotebookScope",
  ]);
  apiKey = data.mistralApiKey || "";
  geminiApiKey = data.geminiApiKey || "";
  currentModel = data.mistralModel || "mistral-small-latest";
  // A stored model id may no longer be offered (e.g. zai-glm-5-2 retired)
  // after an update; fall back to the default so requests never reference
  // a model the API would reject.
  if (!MODEL_LABELS[currentModel]) currentModel = "mistral-small-latest";
  reasoningEnabled = !!data.mistralReasoning;
  modelSelect.value = currentModel;
  reasoningToggle.checked = reasoningEnabled;
  syncReasoningToggleAvailability();

  diarizeEnabled = !!data.mistralDiarize;
  diarizeToggle.checked = diarizeEnabled;
  transcribeLanguage = data.mistralSTTLang || "";
  langSelect.value = transcribeLanguage;
  notebookOutputsEnabled = data.mistralNotebookOutputs !== false;
  notebookOutputsToggle.checked = notebookOutputsEnabled;
  notebookScope = data.mistralNotebookScope === "active" ? "active" : "all";
  notebookScopeSelect.value = notebookScope;
  currentMode = ["chat", "notebook", "stt"].includes(data.mistralMode)
    ? data.mistralMode
    : "chat";
  applyMode();
}

async function saveApiKey(key) {
  apiKey = key.trim();
  await chrome.storage.local.set({ mistralApiKey: apiKey });
}

async function saveGeminiApiKey(key) {
  geminiApiKey = key.trim();
  await chrome.storage.local.set({ geminiApiKey });
}

// The key that authenticates requests for the currently selected model.
function apiKeyForModel(model) {
  return isGeminiModel(model) ? geminiApiKey : apiKey;
}

// reasoning_effort per model (docs.mistral.ai, checked 2026-11):
// - mistral-small-latest / mistral-medium-latest: "none" (minimal thinking,
//   thinking chunk omitted) and "high" (full thinking chunk).
// - mistral-large-4-0: "low" / "medium" / "high" ONLY — Large 4 rejects
//   "none"/"minimal"/"xhigh"/"max" (it always reasons; "low" is the least)
//   and still returns a thinking chunk at every level.
// - zai-glm-5-3: "low" / "high" / "max" (no "none"); content is always a list
//   of thinking/text chunks, which the streaming parser already handles.
function modelSupportsReasoning(model) {
  return model === "mistral-small-latest" ||
    model === "mistral-medium-latest" ||
    model === "mistral-large-4-0" ||
    model === "zai-glm-5-3" ||
    isGeminiModel(model);
}

// Effort sent to the API for a given model, toggle state and current mode.
// The parameter is always sent explicitly: reasoning-native models
// (mistral-large-4-0, zai-glm-5-3) emit a thinking chunk even when
// reasoning_effort is omitted, so toggle-off must be explicit too.
//
// Toggle OFF (Chat and Notebook alike): "none" where supported (Small 4 /
// Medium 3.5), "low" otherwise (Large 4 and GLM 5.3 reject "none").
// Toggle ON, Chat: "high", except "medium" on Large 4 (balance quality /
// latency for general chat).
// Toggle ON, Notebook: reasoning pushed harder for code work — "high"
// everywhere, "max" on GLM 5.3.
function reasoningEffortFor(model, enabled) {
  if (!modelSupportsReasoning(model)) return null;
  if (!enabled) {
    return model === "zai-glm-5-3" || model === "mistral-large-4-0" ? "low" : "none";
  }
  if (currentMode === "notebook") {
    return model === "zai-glm-5-3" ? "max" : "high";
  }
  if (model === "mistral-large-4-0") return "medium";
  return "high";
}

// thinkingConfig sent to the Gemini API for a given model and toggle state.
// Gemini 4 has NO "off" level (ai.google.dev/gemini-api/docs/thinking +
// docs/generate-content/thinking): gemini-4-hydrogen supports only the
// levels low / medium / high (default) / xhigh, `minimal` is rejected with
// an error, and thinkingBudget is deprecated on Gemini 4 (sent alone it is
// mapped with a warning, sent with thinkingLevel or as 0 it returns a 400).
// Toggle OFF therefore maps to "LOW", the lowest supported level.
// Toggle ON, Chat: "MEDIUM" (responsive interactive chat).
// Toggle ON, Notebook: "XHIGH" (deepest reasoning for code work).
// includeThoughts surfaces the reasoning trace in parts flagged `thought`.
function thinkingConfigFor(model, enabled) {
  if (!isGeminiModel(model)) return null;
  if (!enabled) return { thinkingLevel: "LOW", includeThoughts: false };
  return {
    thinkingLevel: currentMode === "notebook" ? "XHIGH" : "MEDIUM",
    includeThoughts: true,
  };
}

function syncReasoningToggleAvailability() {
  const supported = modelSupportsReasoning(currentModel);
  if (!supported) {
    // Force it off visually while disabled so the next send never sends
    // reasoning_effort for an unsupported model.
    reasoningToggle.checked = false;
    reasoningToggleWrap.classList.add("disabled");
    reasoningToggleWrap.title = "Réflexion non disponible pour ce modèle";
  } else {
    reasoningToggle.checked = reasoningEnabled;
    reasoningToggleWrap.classList.remove("disabled");
    reasoningToggleWrap.title = "Afficher le raisonnement du modèle avant la réponse";
  }
}

modelSelect.addEventListener("change", async () => {
  currentModel = modelSelect.value;
  await chrome.storage.local.set({ mistralModel: currentModel });
  syncReasoningToggleAvailability();
});

reasoningToggle.addEventListener("change", async () => {
  reasoningEnabled = reasoningToggle.checked && modelSupportsReasoning(currentModel);
  reasoningToggle.checked = reasoningEnabled;
  await chrome.storage.local.set({ mistralReasoning: reasoningEnabled });
});

// ---- Mode switching (Chat / Notebook / Transcription) ----
function applyMode() {
  const isSTT = currentMode === "stt";
  const isNotebook = currentMode === "notebook";
  modeBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === currentMode);
  });
  chatActions.hidden = isSTT;
  sttActions.hidden = !isSTT;
  chatControls.hidden = isSTT;
  sttControls.hidden = !isSTT;
  notebookControls.hidden = !isNotebook;
  notebookPanel.hidden = !isNotebook;
  chatEl.hidden = isSTT;
  sttArea.hidden = !isSTT;
  chatComposer.hidden = isSTT;
  sttComposer.hidden = !isSTT;
  promptInput.placeholder = isNotebook
    ? "Posez une question sur ce notebook (Kaggle, Colab, Jupyter)…"
    : "Posez une question sur cette page…";

  // Stop selection polling in STT mode (irrelevant, and avoids tab injection).
  if (isSTT) stopSelectionPolling();
  else startSelectionPolling();
}

modeBtns.forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (btn.dataset.mode === currentMode) return;
    // Don't switch away while recording is in flight.
    if (isRecording) return;
    currentMode = btn.dataset.mode;
    await chrome.storage.local.set({ mistralMode: currentMode });
    applyMode();
    if (currentMode === "notebook") refreshNotebookCells(true);
  });
});

// ---- STT settings persistence ----
diarizeToggle.addEventListener("change", async () => {
  diarizeEnabled = diarizeToggle.checked;
  await chrome.storage.local.set({ mistralDiarize: diarizeEnabled });
});

langSelect.addEventListener("change", async () => {
  transcribeLanguage = langSelect.value;
  await chrome.storage.local.set({ mistralSTTLang: transcribeLanguage });
});

// ---- STT helpers ----
function addSTTMessage(text, cls) {
  const div = document.createElement("div");
  div.className = `msg ${cls}`;
  div.textContent = text;
  sttArea.appendChild(div);
  sttArea.scrollTop = sttArea.scrollHeight;
  return div;
}

function addSTTStatus(text) {
  return addSTTMessage(text, "system");
}

function addSTTError(text) {
  return addSTTMessage(text, "error");
}

function clearSTTStatusMessages() {
  sttArea.querySelectorAll(".msg.system, .msg.error").forEach((n) => n.remove());
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// Explicit long form for metadata, e.g. "06 minutes 25 secondes".
function formatDurationLong(seconds) {
  const total = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h > 0) parts.push(`${String(h).padStart(2, "0")} heure${h !== 1 ? "s" : ""}`);
  if (h > 0 || m > 0) parts.push(`${String(m).padStart(2, "0")} minute${m !== 1 ? "s" : ""}`);
  parts.push(`${String(s).padStart(2, "0")} seconde${s !== 1 ? "s" : ""}`);
  return parts.join(" ");
}

function updateRecordTimer() {
  const elapsed = Math.floor((Date.now() - recordStartTime) / 1000);
  recordTimer.textContent = formatDuration(elapsed);
  if (elapsed >= MAX_RECORD_SECONDS) {
    stopRecording();
    addSTTError("Limite de 3 heures atteinte. Enregistrement arrêté automatiquement.");
  }
}

// ---- Tab audio capture ----
// Uses navigator.mediaDevices.getDisplayMedia() to capture the tab's audio.
// This shows a picker dialog where the user selects the tab to share. Unlike
// chrome.tabCapture.getMediaStreamId(), this works from the side panel
// because it only requires the user gesture from clicking "Démarrer" — no
// activeTab grant timing is involved. The audio continues to play normally
// in the tab while being captured, so no AudioContext routing is needed.
async function startRecording() {
  if (isRecording) return;
  if (!apiKey) {
    openKeyDialog(false);
    return;
  }

  clearSTTStatusMessages();
  addSTTStatus("Sélectionnez l'onglet contenant la vidéo et cochez « Partager l'audio ».");

  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });

    // We only need the audio track(s).
    const audioTracks = displayStream.getAudioTracks();
    if (audioTracks.length === 0) {
      displayStream.getTracks().forEach((t) => t.stop());
      throw new Error("no-audio-track");
    }

    // Stop video tracks immediately — we only want audio.
    displayStream.getVideoTracks().forEach((t) => t.stop());

    // Build an audio-only stream for MediaRecorder.
    audioStream = new MediaStream(audioTracks);

    // If the user stops sharing via Chrome's native "Stop sharing" control,
    // stop the recording gracefully.
    audioTracks[0].addEventListener("ended", () => {
      if (isRecording) stopRecording();
    });

    // Set up MediaRecorder.
    recordedChunks = [];
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";
    mediaRecorder = new MediaRecorder(audioStream, { mimeType });
    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recordedChunks.push(e.data);
    };
    mediaRecorder.onstop = handleRecordingStop;
    mediaRecorder.start(1000); // collect chunks every second

    isRecording = true;
    recordStartTime = Date.now();
    recordTimerInterval = setInterval(updateRecordTimer, 1000);

    // Update UI.
    recordBtn.hidden = true;
    stopRecordBtn.hidden = false;
    recordTimer.hidden = false;
    recordTimer.classList.add("recording");
    recordTimer.textContent = "00:00";

    clearSTTStatusMessages();
    addSTTStatus("Enregistrement en cours… Cliquez sur Arrêter quand vous avez fini.");
  } catch (err) {
    console.error("Recording start failed:", err);
    if (err.name === "NotAllowedError") {
      addSTTError("Partage annulé. Cliquez sur « Démarrer » et choisissez l'onglet contenant la vidéo à transcrire.");
    } else if (err.message === "no-audio-track") {
      addSTTError("Aucune piste audio reçue. Cochez « Partager l'audio de l'onglet » dans la boîte de dialogue de sélection.");
    } else {
      addSTTError("Échec du démarrage de l'enregistrement : " + (err.message || err));
    }
    cleanupRecording();
  }
}

function stopRecording() {
  if (!isRecording) return;
  isRecording = false;

  if (recordTimerInterval) {
    clearInterval(recordTimerInterval);
    recordTimerInterval = null;
  }

  recordBtn.hidden = false;
  stopRecordBtn.hidden = true;
  recordTimer.hidden = true;
  recordTimer.classList.remove("recording");

  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
}

async function handleRecordingStop() {
  const duration = (Date.now() - recordStartTime) / 1000;
  cleanupRecording();

  if (recordedChunks.length === 0) {
    addSTTError("Aucun audio enregistré. Lancez la lecture de la vidéo avant de démarrer l'enregistrement.");
    return;
  }

  const blob = new Blob(recordedChunks, { type: "audio/webm" });
  const sizeMB = (blob.size / (1024 * 1024)).toFixed(1);
  console.log(`[STT] Enregistrement : ${duration.toFixed(0)}s, ${sizeMB} MB`);

  if (blob.size < 1000) {
    addSTTError("L'audio enregistré est trop court. Assurez-vous que la vidéo émet du son.");
    return;
  }

  clearSTTStatusMessages();
  addSTTStatus("Transcription en cours…");

  try {
    const result = await transcribeAudio(blob);
    clearSTTStatusMessages();
    displayTranscription(result, duration);
    await saveTranscription(result, duration);
  } catch (err) {
    clearSTTStatusMessages();
    addSTTError("Échec de la transcription : " + (err.message || err));
    console.error(err);
  }
}

function cleanupRecording() {
  if (audioStream) {
    audioStream.getTracks().forEach((t) => t.stop());
    audioStream = null;
  }
  if (audioContext) {
    try { audioContext.close(); } catch (_) {}
    audioContext = null;
  }
  mediaRecorder = null;
}

// ---- Mistral transcription API call ----
// Sends the recorded audio blob as multipart/form-data to the
// /v1/audio/transcriptions endpoint. When diarization is enabled, the
// `diarize` and `timestamp_granularities` parameters are sent; the language
// parameter is omitted in that case (the API does not allow both).
async function transcribeAudio(blob) {
  const formData = new FormData();
  formData.append("model", STT_MODEL);
  formData.append("file", blob, "audio.webm");

  if (diarizeEnabled) {
    formData.append("diarize", "true");
    formData.append("timestamp_granularities", "segment");
  } else if (transcribeLanguage) {
    formData.append("language", transcribeLanguage);
  }

  const res = await fetch(STT_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const err = await res.json();
      if (err && err.message) detail = err.message;
    } catch (_) {}
    if (res.status === 401) {
      addSTTError("Clé API invalide ou expirée. Cliquez sur l'engrenage pour la mettre à jour.");
      openKeyDialog(true);
    }
    throw new Error(detail);
  }

  return await res.json();
}

// ---- Transcription display ----
// `diarizedOverride` is used when re-opening a saved transcription from
// history (the current `diarizeEnabled` state may have changed since).

// Group consecutive segments by speaker: returns [{ label, text }].
function groupSegmentsBySpeaker(result) {
  const groups = [];
  let currentKey = null;
  let current = null;
  for (const seg of result.segments) {
    const label = seg.speaker_id != null
      ? `Locuteur ${parseInt(String(seg.speaker_id).replace(/\D/g, ""), 10)}`
      : (seg.speaker || "Locuteur");
    const key = seg.speaker_id != null ? String(seg.speaker_id) : label;
    const text = (seg.text || "").trim();
    if (key !== currentKey) {
      current = { label, text };
      groups.push(current);
      currentKey = key;
    } else {
      current.text += (current.text ? " " : "") + text;
    }
  }
  return groups;
}

// Build a Markdown document from a transcription result.
function buildTranscriptionMarkdown(result, duration, showDiarized) {
  const lines = ["# Transcription", ""];
  const meta = [formatDurationLong(duration)];
  if (result.language) meta.push(`Langue : ${result.language}`);
  if (showDiarized) meta.push("Diarisation");
  lines.push(`_${meta.join(" · ")}_`, "");
  if (showDiarized && Array.isArray(result.segments) && result.segments.length > 0) {
    for (const g of groupSegmentsBySpeaker(result)) {
      lines.push(`**${g.label}** : ${g.text}`, "");
    }
  } else {
    lines.push(result.text || "(transcription vide)", "");
  }
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

// Trigger a browser download of the given Markdown content.
function downloadMarkdownFile(markdown) {
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  a.href = url;
  a.download = `transcription-${stamp}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function displayTranscription(result, duration, diarizedOverride) {
  const showDiarized = diarizedOverride !== undefined ? diarizedOverride : diarizeEnabled;
  const div = document.createElement("div");
  div.className = "stt-result";

  // Header: metadata + copy button.
  const header = document.createElement("div");
  header.className = "stt-result-header";
  const meta = document.createElement("div");
  meta.className = "stt-result-meta";
  const parts = [formatDurationLong(duration)];
  if (result.language) parts.push(`Langue : ${result.language}`);
  if (showDiarized) parts.push("Diarisation");
  meta.textContent = parts.join(" · ");

  const actions = document.createElement("div");
  actions.className = "stt-result-actions";

  const copyBtn = document.createElement("button");
  copyBtn.className = "stt-copy-btn";
  copyBtn.textContent = "Copier";
  copyBtn.addEventListener("click", () => {
    let copyText = result.text || "";
    if (showDiarized && Array.isArray(result.segments) && result.segments.length > 0) {
      copyText = groupSegmentsBySpeaker(result)
        .map((g) => `[${g.label}] : ${g.text}`)
        .join("\n\n");
    }
    navigator.clipboard.writeText(copyText).then(() => {
      copyBtn.textContent = "Copié";
      copyBtn.classList.add("copied");
      setTimeout(() => {
        copyBtn.textContent = "Copier";
        copyBtn.classList.remove("copied");
      }, 2000);
    });
  });

  const exportBtn = document.createElement("button");
  exportBtn.className = "stt-copy-btn";
  exportBtn.textContent = "Exporter en Markdown";
  exportBtn.addEventListener("click", () => {
    const markdown = buildTranscriptionMarkdown(result, duration, showDiarized);
    downloadMarkdownFile(markdown);
    exportBtn.textContent = "Exporté";
    exportBtn.classList.add("copied");
    setTimeout(() => {
      exportBtn.textContent = "Exporter en Markdown";
      exportBtn.classList.remove("copied");
    }, 2000);
  });

  header.appendChild(meta);
  actions.appendChild(copyBtn);
  actions.appendChild(exportBtn);
  header.appendChild(actions);
  div.appendChild(header);

  // Content: diarized segments or plain text.
  if (showDiarized && Array.isArray(result.segments) && result.segments.length > 0) {
    const segContainer = document.createElement("div");
    segContainer.className = "stt-segments";
    let currentSpeakerKey = null;
    let currentTextDiv = null;
    for (const seg of result.segments) {
      const speakerLabel = seg.speaker_id != null
        ? `Locuteur ${parseInt(String(seg.speaker_id).replace(/\D/g, ""), 10)}`
        : (seg.speaker || "Locuteur");
      const speakerKey = seg.speaker_id != null ? String(seg.speaker_id) : speakerLabel;
      const segText = (seg.text || "").trim();
      if (speakerKey !== currentSpeakerKey) {
        currentSpeakerKey = speakerKey;
        const segDiv = document.createElement("div");
        segDiv.className = "stt-segment";
        const speaker = document.createElement("div");
        speaker.className = "stt-speaker";
        speaker.textContent = speakerLabel;
        currentTextDiv = document.createElement("div");
        currentTextDiv.className = "stt-segment-text";
        currentTextDiv.textContent = segText;
        segDiv.appendChild(speaker);
        segDiv.appendChild(currentTextDiv);
        segContainer.appendChild(segDiv);
      } else {
        currentTextDiv.textContent += (currentTextDiv.textContent ? " " : "") + segText;
      }
    }
    div.appendChild(segContainer);
  } else {
    const textDiv = document.createElement("div");
    textDiv.textContent = result.text || "(transcription vide)";
    div.appendChild(textDiv);
  }

  sttArea.appendChild(div);
  sttArea.scrollTop = sttArea.scrollHeight;
}

// ---- STT event wiring ----
recordBtn.addEventListener("click", startRecording);
stopRecordBtn.addEventListener("click", stopRecording);

// ---- STT history persistence ----
function deriveTranscriptionTitle(text) {
  const t = (text || "Transcription").trim();
  return t.length > 48 ? t.slice(0, 48) + "…" : t;
}

async function loadTranscriptions() {
  const data = await chrome.storage.local.get("transcriptions");
  transcriptions = Array.isArray(data.transcriptions) ? data.transcriptions : [];
}

async function persistTranscriptions() {
  transcriptions.sort((a, b) => b.createdAt - a.createdAt);
  if (transcriptions.length > MAX_TRANSCRIPTIONS) {
    transcriptions = transcriptions.slice(0, MAX_TRANSCRIPTIONS);
  }
  await chrome.storage.local.set({ transcriptions });
}

async function saveTranscription(result, duration) {
  const record = {
    id: genId(),
    title: deriveTranscriptionTitle(result.text),
    createdAt: Date.now(),
    duration: duration,
    language: result.language || "",
    diarized: diarizeEnabled,
    text: result.text || "",
    segments: (diarizeEnabled && Array.isArray(result.segments)) ? result.segments : [],
  };
  currentTranscriptionId = record.id;
  transcriptions.unshift(record);
  await persistTranscriptions();
}

function startNewTranscription() {
  currentTranscriptionId = null;
  sttArea.innerHTML = "";
  closeSTTHistory();
  addSTTStatus(
    "Lancez la lecture de la vidéo dans l'onglet actif, puis cliquez sur « Démarrer » pour enregistrer son audio et le transcrire."
  );
}

async function openTranscription(id) {
  const t = transcriptions.find((c) => c.id === id);
  if (!t) return;
  currentTranscriptionId = id;
  sttArea.innerHTML = "";
  // Rebuild the transcription display from stored data.
  displayTranscription(
    { text: t.text, language: t.language, segments: t.segments },
    t.duration,
    t.darized
  );
  closeSTTHistory();
}

async function deleteTranscription(id) {
  transcriptions = transcriptions.filter((c) => c.id !== id);
  if (currentTranscriptionId === id) {
    startNewTranscription();
  }
  await persistTranscriptions();
  renderSTTHistoryList();
}

async function clearAllTranscriptions() {
  transcriptions = [];
  currentTranscriptionId = null;
  startNewTranscription();
  await chrome.storage.local.set({ transcriptions: [] });
  renderSTTHistoryList();
}

function renderSTTHistoryList() {
  sttHistoryList.innerHTML = "";
  if (transcriptions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Aucune transcription enregistrée.";
    sttHistoryList.appendChild(empty);
    return;
  }
  for (const t of transcriptions) {
    const item = document.createElement("div");
    item.className = "history-item" + (t.id === currentTranscriptionId ? " active" : "");
    item.dataset.id = t.id;

    const main = document.createElement("div");
    main.className = "history-item-main";
    const titleEl = document.createElement("div");
    titleEl.className = "history-item-title";
    titleEl.textContent = t.title || "Sans titre";
    const meta = document.createElement("div");
    meta.className = "history-item-meta";
    const metaParts = [fmtDate(t.createdAt), formatDuration(t.duration || 0)];
    if (t.darized) metaParts.push("Diarisation");
    if (t.language) metaParts.push(t.language);
    meta.textContent = metaParts.join(" · ");
    main.appendChild(titleEl);
    main.appendChild(meta);

    const del = document.createElement("button");
    del.className = "history-del";
    del.title = "Supprimer";
    del.textContent = "✕";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteTranscription(t.id);
    });

    item.appendChild(main);
    item.appendChild(del);
    item.addEventListener("click", () => openTranscription(t.id));
    sttHistoryList.appendChild(item);
  }
}

function openSTTHistory() {
  renderSTTHistoryList();
  sttHistoryPanel.hidden = false;
}
function closeSTTHistory() {
  sttHistoryPanel.hidden = true;
}

newTranscriptionBtn.addEventListener("click", startNewTranscription);
sttHistoryBtn.addEventListener("click", openSTTHistory);
sttHistoryClose.addEventListener("click", closeSTTHistory);
sttHistoryClear.addEventListener("click", async () => {
  if (confirm("Supprimer toutes les transcriptions enregistrées ?")) {
    await clearAllTranscriptions();
  }
});
// sttSettingsBtn is wired through the settings dropdown menu (settingsBtns).

// ---- Conversation persistence ----
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function fmtDate(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "short" }) +
    " " + d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function deriveTitle(messages) {
  const firstUser = messages.find((m) => m.role === "user");
  const t = (firstUser && firstUser.content || "Nouvelle conversation").trim();
  return t.length > 48 ? t.slice(0, 48) + "…" : t;
}

async function loadConversations() {
  const data = await chrome.storage.local.get("conversations");
  conversations = Array.isArray(data.conversations) ? data.conversations : [];
}

async function persistConversations() {
  // Keep the most recent ones and cap to avoid unbounded growth.
  conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  if (conversations.length > MAX_CONVERSATIONS) {
    conversations = conversations.slice(0, MAX_CONVERSATIONS);
  }
  await chrome.storage.local.set({ conversations });
}

function currentConv() {
  return conversations.find((c) => c.id === currentConvId) || null;
}

// Persist the in-memory `history` into its conversation record (creating one
// on first message). Called after each exchange.
async function syncCurrentConversation() {
  if (history.length === 0) return;
  let conv = currentConv();
  if (!conv) {
    conv = {
      id: genId(),
      title: deriveTitle(history),
      model: currentModel,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: history,
    };
    currentConvId = conv.id;
    conversations.unshift(conv);
  } else {
    conv.messages = history;
    conv.updatedAt = Date.now();
    conv.model = currentModel;
  }
  await persistConversations();
}

// Render the chat area from a conversation's messages.
function renderChat() {
  chatEl.innerHTML = "";
  if (currentConvId === null || history.length === 0) {
    addSystem(currentConvId === null
      ? "Nouvelle conversation. Posez une question sur la page courante."
      : "Posez une question sur la page courante (Mistral répond à partir de son contenu).");
    return;
  }
  for (const m of history) {
    if (m.role === "assistant") {
      addAssistantBubble(m.reasoning || "", m.content);
    } else {
      addUserMsg(m.content, m.selection);
    }
  }
}

function startNewConversation() {
  currentConvId = null;
  history = [];
  lastContext = null;
  renderChat();
  closeHistory();
  promptInput.focus();
}

async function openConversation(id) {
  const conv = conversations.find((c) => c.id === id);
  if (!conv) return;
  currentConvId = id;
  history = conv.messages.slice(); // copy so edits don't mutate stored array indirectly
  // Reflect that conversation's model in the selector.
  if (MODEL_LABELS[conv.model]) {
    currentModel = conv.model;
    modelSelect.value = conv.model;
  }
  renderChat();
  closeHistory();
  promptInput.focus();
}

async function deleteConversation(id) {
  conversations = conversations.filter((c) => c.id !== id);
  if (currentConvId === id) {
    startNewConversation();
  }
  await persistConversations();
  renderHistoryList();
}

async function clearAllConversations() {
  conversations = [];
  currentConvId = null;
  history = [];
  renderChat();
  await chrome.storage.local.set({ conversations: [] });
  renderHistoryList();
}

function renderHistoryList() {
  historyList.innerHTML = "";
  if (conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Aucune conversation enregistrée.";
    historyList.appendChild(empty);
    return;
  }
  // Already sorted most-recent first by persistConversations.
  for (const conv of conversations) {
    const item = document.createElement("div");
    item.className = "history-item" + (conv.id === currentConvId ? " active" : "");
    item.dataset.id = conv.id;

    const main = document.createElement("div");
    main.className = "history-item-main";
    const titleEl = document.createElement("div");
    titleEl.className = "history-item-title";
    titleEl.textContent = conv.title || "Sans titre";
    const meta = document.createElement("div");
    meta.className = "history-item-meta";
    const label = MODEL_LABELS[conv.model] || conv.model || "";
    meta.textContent = `${fmtDate(conv.updatedAt)} · ${label} · ${conv.messages.length} msg`;
    main.appendChild(titleEl);
    main.appendChild(meta);

    const del = document.createElement("button");
    del.className = "history-del";
    del.title = "Supprimer";
    del.textContent = "✕";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteConversation(conv.id);
    });

    item.appendChild(main);
    item.appendChild(del);
    item.addEventListener("click", () => openConversation(conv.id));
    historyList.appendChild(item);
  }
}

function openHistory() {
  renderHistoryList();
  historyPanel.hidden = false;
}
function closeHistory() {
  historyPanel.hidden = true;
}

newChatBtn.addEventListener("click", startNewConversation);
historyBtn.addEventListener("click", openHistory);
historyClose.addEventListener("click", closeHistory);
historyClear.addEventListener("click", async () => {
  if (confirm("Supprimer toutes les conversations enregistrées ?")) {
    await clearAllConversations();
  }
});

// ---- API key dialogs (Mistral / Gemini) ----
const keyDialogs = {
  mistral: {
    dialog: keyDialog, input: apiKeyInput, error: keyError,
    saveBtn: keySave, cancelBtn: keyCancel,
    getKey: () => apiKey, save: saveApiKey,
  },
  gemini: {
    dialog: geminiKeyDialog, input: geminiKeyInput, error: geminiKeyError,
    saveBtn: geminiKeySave, cancelBtn: geminiKeyCancel,
    getKey: () => geminiApiKey, save: saveGeminiApiKey,
  },
};

function openKeyDialogFor(provider, prefill = true) {
  const d = keyDialogs[provider];
  d.error.hidden = true;
  d.error.textContent = "";
  d.input.value = prefill ? d.getKey() : "";
  d.dialog.hidden = false;
  d.input.focus();
}

function closeKeyDialogFor(provider) {
  keyDialogs[provider].dialog.hidden = true;
}

// Kept for callers that mean the Mistral dialog specifically.
function openKeyDialog(prefill = true) { openKeyDialogFor("mistral", prefill); }
function closeKeyDialog() { closeKeyDialogFor("mistral"); }

for (const [provider, d] of Object.entries(keyDialogs)) {
  d.saveBtn.addEventListener("click", async () => {
    const val = d.input.value.trim();
    if (val.length < 10) {
      d.error.textContent = "La clé paraît trop courte. Vérifiez votre saisie.";
      d.error.hidden = false;
      return;
    }
    await d.save(val);
    closeKeyDialogFor(provider);
    if (history.length === 0) {
      addSystem("Clé enregistrée. Posez votre première question sur la page courante.");
    }
  });
  d.cancelBtn.addEventListener("click", () => closeKeyDialogFor(provider));
}

// ---- Settings dropdown menus ----
function closeAllSettingsMenus() {
  for (const { btn, menu } of settingsBtns) {
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }
}

for (const { btn, menu } of settingsBtns) {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = menu.hidden;
    closeAllSettingsMenus();
    if (willOpen) {
      menu.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    }
  });
  menu.querySelectorAll(".settings-menu-item").forEach((item) => {
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAllSettingsMenus();
      openKeyDialogFor(item.dataset.provider, true);
    });
  });
}

document.addEventListener("click", (e) => {
  if (!e.target.closest(".settings-wrap")) closeAllSettingsMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAllSettingsMenus();
});

// ---- Page content extraction ----
// Runs in the active tab's page via chrome.scripting. Returns up to ~64k chars
// of the main readable text so the model can answer "about this page".
function extractPageContent() {
  // Executed in the page context (no access to chrome.* APIs here).
  const title = document.title || "";
  const url = location.href;

  // Work on a CLONE so we never mutate the real page DOM the user is viewing.
  function cleanText(rootEl) {
    if (!rootEl) return "";
    const clone = rootEl.cloneNode(true);
    clone.querySelectorAll(
      "script, style, noscript, iframe, svg, canvas, template"
    ).forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  // Try the most specific containers first, then fall back to <body>.
  let text =
    cleanText(document.querySelector("article")) ||
    cleanText(document.querySelector("main")) ||
    cleanText(document.querySelector('[role="main"]')) ||
    cleanText(document.body);

  const MAX = 64000;
  if (text.length > MAX) text = text.slice(0, MAX) + "\n[…tronqué]";
  return { title, url, text };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- PDF support ----
// When the active tab points to a PDF (Content-Type: application/pdf), the DOM
// exposed by Chrome's built-in viewer is essentially empty, so extractPageContent
// returns nothing. We instead fetch the bytes and parse the text layer with
// pdf.js. The HTML path below stays unchanged for normal pages.
const PDF_MAX = 64000;

// Parse a PDF ArrayBuffer into up to PDF_MAX chars of text, using pdf.js loaded
// in the side panel. Shared by both fetch paths below.
async function parsePdfText(arrayBuffer) {
  const pdfjsLib = window.pdfjsLib;
  if (!pdfjsLib) throw new Error("pdf.js non chargé");
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    chrome.runtime.getURL("vendor/pdf.worker.min.js");

  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  console.log("[PDF] parsé,", pdf.numPages, "page(s)");

  let text = "";
  for (let i = 1; i <= pdf.numPages && text.length < PDF_MAX; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    text += content.items.map((it) => it.str).join(" ") + "\n\n";
  }
  if (text.length > PDF_MAX) text = text.slice(0, PDF_MAX) + "\n[…tronqué]";
  return text;
}

// Fetch the PDF bytes FROM THE ACTIVE TAB'S PAGE CONTEXT (same-origin with the
// PDF host). This is the key trick for bot-protected CDNs (e.g. ScienceDirect):
// a fetch issued by the extension is cross-origin and flagged as automated, so
// the CDN returns a "Security verification" JS challenge page instead of the
// PDF. But the browser already passed that challenge during the tab's top-level
// navigation (it executed the challenge JS, got a clearance cookie, reloaded).
// A fetch injected into the tab is same-origin, carries that clearance cookie
// automatically, and presents Sec-Fetch-Site: same-origin — so the CDN serves
// the real PDF bytes. We then parse them with pdf.js in the side panel.
//
// Returns the extracted text if the tab serves a PDF, or `null` if it's not a
// PDF (caller falls back to the DOM path). Throws on injection/parse failure.
async function fetchPdfTextViaTab(tab) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async () => {
      const res = await fetch(location.href, { credentials: "same-origin" });
      const ct = res.headers.get("content-type") || "";
      const buf = await res.arrayBuffer();
      return { ct, buf };
    },
  });
  if (!result) return null;
  const ct = (result.ct || "").toLowerCase();
  console.log("[PDF via tab] HTTP", "(in-page)", "Content-Type:", ct || "(absent)", "octets:", result.buf?.byteLength);
  if (!ct.includes("application/pdf")) {
    console.log("[PDF via tab] pas un PDF -> repli");
    return null;
  }
  return await parsePdfText(result.buf);
}

// Fallback: fetch the PDF bytes from the extension's side-panel context. This
// works for plain (unprotected) PDF URLs, but bot-protected CDNs will return an
// HTML challenge page here (see fetchPdfTextViaTab for why). credentials:
// "include" sends the browser's cookies for the host; the reading is only
// allowed once the user has granted the optional host permission for that
// specific origin (optional_host_permissions + chrome.permissions.request),
// asked for on demand here. We use GET (not HEAD) because many PDF
// URLs are AWS S3 signed URLs whose SigV4 signature is bound to the HTTP method.
//
// Returns the extracted text if the URL serves a PDF, or `null` if it's not a
// PDF or the user declined the optional permission. Throws on network/parse
// failure.
async function fetchPdfTextViaExtension(url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch (_) {
    return null; // URL non analysable (ex: about:blank) : pas de repli possible.
  }
  if (!origin.startsWith("http")) {
    return null; // file://, data:…hors périmètre des host permissions.
  }
  const originPattern = origin + "/*";
  const granted = await chrome.permissions.request({ origins: [originPattern] });
  if (!granted) {
    console.log("[PDF via ext] permission refusée pour", originPattern);
    return null;
  }
  const res = await fetch(url, { redirect: "follow", credentials: "include" });
  if (!res.ok) throw new Error(`fetch ${res.status}`);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  console.log("[PDF via ext] HTTP", res.status, "Content-Type:", ct || "(absent)");
  if (!ct.includes("application/pdf")) {
    let snippet = "";
    try {
      snippet = (await res.clone().text()).slice(0, 200).replace(/\s+/g, " ");
    } catch (_) {}
    console.log("[PDF via ext] pas un PDF. Extrait:", snippet);
    return null;
  }
  const data = await res.arrayBuffer();
  return await parsePdfText(data);
}

// Ask the optional host permission needed to inject into the active tab.
// Must be called from a user gesture (send()): when the tab's URL is visible
// (activeTab grant or an existing origin grant) only that origin is requested;
// when the URL is hidden (no access at all yet) the whole <all_urls> pattern
// declared in optional_host_permissions is requested instead.
// chrome.permissions.request shows Chrome's native dialog warning that the
// extension will read and modify the site's data. Returns true when granted.
async function ensurePageAccess(tab) {
  let pattern = "<all_urls>";
  try {
    const origin = new URL(tab.url || "").origin;
    if (origin.startsWith("http")) pattern = origin + "/*";
  } catch (_) {
    // URL not visible: keep the <all_urls> fallback.
  }
  try {
    if (await chrome.permissions.contains({ origins: [pattern] })) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch (err) {
    console.warn("permissions.request failed:", err.message);
    return false;
  }
}

async function fetchPageContent() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return null;
  if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
    // Cannot inject into internal pages.
    return { url: tab.url, title: tab.title, text: "" };
  }

  // PDF branch. Try the in-tab (same-origin) fetch first: it passes bot
  // protection that blocks the extension's cross-origin fetch. If injection
  // fails (e.g. the built-in PDF viewer is not injectable) or the response
  // isn't a PDF, fall back to the extension-side fetch, then to the DOM path.
  try {
    const pdfText = await fetchPdfTextViaTab(tab);
    if (pdfText !== null) {
      return { url: tab.url, title: tab.title || "Document PDF", text: pdfText };
    }
  } catch (err) {
    console.warn("[PDF via tab] échec injection:", err.message);
  }
  try {
    const pdfText = await fetchPdfTextViaExtension(tab.url);
    if (pdfText !== null) {
      return { url: tab.url, title: tab.title || "Document PDF", text: pdfText };
    }
  } catch (err) {
    console.warn("[PDF via ext] échec:", err.message);
  }

  async function run() {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageContent,
    });
    return result;
  }

  // SPAs (Next.js, React…) change the URL instantly but render content async.
  // Retry a few times if the extracted text is suspiciously thin.
  try {
    let result = await run();
    const MIN = 200;
    for (let i = 0; i < 3 && (!result || result.text.length < MIN); i++) {
      await sleep(450);
      result = await run();
    }
    return result;
  } catch (err) {
    // No access to this origin yet (no activeTab, host permission not granted):
    // ask at runtime — Chrome's native dialog warns the user — then retry once.
    if (await ensurePageAccess(tab)) {
      try {
        return await run();
      } catch (err2) {
        console.warn("extract failed after permission grant:", err2);
      }
    } else {
      console.warn("extract failed:", err);
    }
    return { url: tab.url, title: tab.title, text: "" };
  }
}

// ---- Live text selection from the active tab ----
// The side panel and the page are separate documents, so the panel cannot see
// window.getSelection() of the page directly. We poll the active tab's
// selection periodically (only while the panel is open) and mirror it in a
// preview box above the prompt. Polling (vs. an injected listener) follows tab
// switches and reloads automatically without re-injection bookkeeping.
const SELECTION_MAX = 8000;
const SELECTION_PREVIEW = 150;

function updateSelectionBox(text) {
  currentSelection = (text || "").slice(0, SELECTION_MAX);
  if (currentSelection) {
    const preview = currentSelection.length > SELECTION_PREVIEW
      ? currentSelection.slice(0, SELECTION_PREVIEW) + "…"
      : currentSelection;
    selectionTextEl.textContent = preview;
    selectionBox.hidden = false;
  } else {
    selectionTextEl.textContent = "";
    selectionBox.hidden = true;
  }
}

// Returns true when the selection was successfully refreshed (or deliberately
// cleared), false when the tab could not be polled — in that case
// currentSelection may be stale.
async function pollSelectionOnce() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return false;
  if (/^(chrome|edge|about|chrome-extension|file):/i.test(tab.url || "")) {
    updateSelectionBox("");
    return true;
  }
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.getSelection().toString(),
    });
    updateSelectionBox(result || "");
    return true;
  } catch (err) {
    // No access to this tab (e.g. restricted page): leave the box as-is.
    return false;
  }
}

function startSelectionPolling() {
  if (selectionPollTimer) return;
  pollSelectionOnce();
  selectionPollTimer = setInterval(pollSelectionOnce, 500);
}

function stopSelectionPolling() {
  if (selectionPollTimer) {
    clearInterval(selectionPollTimer);
    selectionPollTimer = null;
  }
}

// Clear button: remove the actual selection in the page so the next poll keeps
// the box hidden, then hide locally for immediate feedback.
selectionClear.addEventListener("click", async () => {
  updateSelectionBox("");
  const tab = await getActiveTab();
  if (!tab || !tab.id) return;
  if (/^(chrome|edge|about|chrome-extension|file):/i.test(tab.url || "")) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => { const s = window.getSelection(); if (s) s.removeAllRanges(); },
    });
  } catch (err) {
    // Ignore: box is already hidden locally.
  }
});

// ---- Notebook mode (Kaggle / Colab / Jupyter) ----
// In chat mode the whole page text is sent as context; on notebook platforms
// the cells drown in UI noise and the 64k cap drops real cells. In notebook
// mode we instead extract the cells one by one (source + optional output) and
// send them structured, so the model actually sees the code.

const NOTEBOOK_TEXT_MAX = 64000;

// Executed in the active tab's page (or in each of its frames) via
// chrome.scripting: must be fully self-contained (no closure variables —
// the function source is serialized).
function extractNotebook() {
  const OUTPUT_MAX = 2000; // per-cell output cap
  const title = document.title || "";
  const url = location.href;
  const host = location.hostname || "";

  let platform = "generic";
  if (/(^|\.)kaggle\.com$/.test(host)) platform = "kaggle";
  else if (/(^|\.)colab\.research\.google\.com$/.test(host)) platform = "colab";
  else if (/(^|\.)(localhost|127\.0\.0\.1)$/.test(host) || /jupyter/i.test(host)) platform = "jupyter";

  const textOf = (el, max) => {
    if (!el) return "";
    let t = (el.innerText || el.textContent || "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (max && t.length > max) t = t.slice(0, max) + "\n[…tronqué]";
    return t;
  };

  // Nearest ancestor that looks like a cell container (Kaggle's editor uses
  // data-testid="kernel-cell…", JupyterLab .jp-Cell, Colab/classic .cell…).
  // Sub-parts of a cell (input/output/header/toolbar) are excluded so the
  // walk stops at the cell wrapper itself.
  const cellAncestor = (el) =>
    el && el.closest(
      '[data-testid*="cell" i]:not([data-testid*="input" i]):not([data-testid*="output" i]):not([data-testid*="header" i]):not([data-testid*="toolbar" i]), ' +
      '[data-cell-id], .jp-Cell, .cell, .code_cell, .markdown_cell'
    );

  const activeEl = cellAncestor(document.activeElement);

  const isMarkdownEl = (el) => {
    const cls = typeof el.className === "string" ? el.className : "";
    const tid = (el.getAttribute && el.getAttribute("data-testid")) || "";
    const dtype = (el.getAttribute && (el.getAttribute("data-type") || el.getAttribute("data-cell-type"))) || "";
    return /markdown/i.test(tid) || /markdown/i.test(dtype) ||
      /markdown|text_cell/i.test(cls) ||
      el.matches(".markdown_cell, .jp-MarkdownCell, .text_cell");
  };

  // Prefer the editor content so CodeMirror gutters / line numbers don't leak in.
  const editorOf = (el) =>
    el.querySelector(".cm-content") ||
    el.querySelector(".CodeMirror") ||
    el.querySelector(".input_area") ||
    el.querySelector(".inputarea") ||
    el.querySelector(".input");

  const outputOf = (el) =>
    el.querySelector('[data-testid="kernel-cell-output"]') || // Kaggle editor
    el.querySelector(".output_area") ||
    el.querySelector(".outputarea") ||
    el.querySelector(".jp-OutputArea") ||
    el.querySelector(".output");

  // 1) Explicit cell containers, most specific first; the first selector
  //    yielding cells wins. Nested matches are dropped (dedup).
  const cellSelectors = [
    '[data-testid="kernel-cell"]', // Kaggle editor cell wrapper
    "[data-cell-id]",
    ".jp-Cell", // JupyterLab
    ".cell", // Colab, Jupyter classic, older Kaggle
    ".code_cell, .markdown_cell", // very old Jupyter
    // Last resort: any kernel-cell testid that is not a sub-part of a cell.
    '[data-testid*="kernel-cell" i]:not([data-testid*="output" i]):not([data-testid*="input" i]):not([data-testid*="header" i]):not([data-testid*="toolbar" i]):not([data-testid*="action" i])',
  ];
  let cellEls = [];
  for (const sel of cellSelectors) {
    const found = Array.from(document.querySelectorAll(sel));
    const top = found.filter((el) => !found.some((o) => o !== el && o.contains(el)));
    if (top.length) { cellEls = top; break; }
  }

  // 2) Complement with one container per CodeMirror editor not already
  //    covered: catches editors whose wrapper has no recognizable
  //    class/testid. An editor inside an already-selected container (or in a
  //    container that contains one) adds nothing.
  for (const ed of Array.from(document.querySelectorAll(".cm-content, .CodeMirror"))) {
    const c = cellAncestor(ed) || ed.closest(".cm-editor") || ed.parentElement;
    if (!c) continue;
    if (cellEls.some((s) => s === c || s.contains(c) || c.contains(s))) continue;
    cellEls.push(c);
  }

  // Keep the notebook order (document order).
  cellEls.sort((a, b) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  );

  const cells = [];
  for (const el of cellEls) {
    const editor = editorOf(el) || (el.matches(".cm-content, .CodeMirror") ? el : null);
    const outputEl = outputOf(el) || (el.parentElement ? outputOf(el.parentElement) : null);
    const source = textOf(editor || el, 0);
    const output = outputEl ? textOf(outputEl, OUTPUT_MAX) : "";
    if (!source && !output) continue;
    const type = isMarkdownEl(el) ? "markdown" : (editor || outputEl ? "code" : "markdown");
    cells.push({
      index: cells.length + 1,
      type,
      source,
      output,
      active: !!activeEl && (el === activeEl || el.contains(activeEl) || activeEl.contains(el)),
    });
  }

  return { platform, title, url, cells };
}

// Format the selected cells as the notebook context block sent to the model.
function buildNotebookText(state, cells) {
  const lines = [
    `Plateforme détectée : ${state.platform}`,
    `Titre : ${state.title || "(sans titre)"}`,
    `URL : ${state.url || "(inconnue)"}`,
    `Cellules envoyées : ${cells.length}/${state.cells.length}`,
    "",
  ];
  for (const c of cells) {
    lines.push(`----- CELLULE ${c.index} (${c.type})${c.active ? " — cellule active" : ""} -----`);
    if (c.source) {
      lines.push("```" + (c.type === "code" ? "python" : "markdown"));
      lines.push(c.source);
      lines.push("```");
    }
    if (c.output && notebookOutputsEnabled) {
      lines.push("SORTIE D'EXÉCUTION :");
      lines.push("```");
      lines.push(c.output);
      lines.push("```");
    }
    lines.push("");
  }
  let text = lines.join("\n");
  if (text.length > NOTEBOOK_TEXT_MAX) text = text.slice(0, NOTEBOOK_TEXT_MAX) + "\n[…tronqué]";
  return text;
}

// Extract the notebook cells from the active tab. Also refreshes the global
// notebookState (used by the cell picker) and returns a lastContext-shaped
// object: { url, title, text, notebook }.
async function fetchNotebookContent() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return null;
  if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || "")) {
    return { url: tab.url, title: tab.title, text: "", notebook: null };
  }
  // Notebook editors (Kaggle in particular) may embed the cells in an
  // iframe, so inject into every frame of the tab and keep the frame that
  // returned the most cells.
  async function extractFrames() {
    return await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: extractNotebook,
    });
  }
  const pickBest = (results) => {
    let best = null;
    for (const r of results || []) {
      const res = r && r.result;
      if (res && Array.isArray(res.cells) && (!best || res.cells.length > best.cells.length)) {
        best = res;
      }
    }
    return best;
  };
  try {
    const results = await extractFrames();
    console.log("[notebook] frames:", (results || []).map((r) => ({
      frameId: r.frameId,
      cells: r.result && Array.isArray(r.result.cells) ? r.result.cells.length : 0,
    })));
    notebookState = pickBest(results);
  } catch (err) {
    // No access to this origin yet (no activeTab, host permission not granted):
    // ask at runtime — Chrome's native dialog warns the user — then retry once.
    if (await ensurePageAccess(tab)) {
      try {
        notebookState = pickBest(await extractFrames());
      } catch (err2) {
        console.warn("extractNotebook failed after permission grant:", err2);
        notebookState = null;
      }
    } else {
      console.warn("extractNotebook failed:", err);
      notebookState = null;
    }
  }
  renderNotebookCells();
  if (!notebookState || !Array.isArray(notebookState.cells) || notebookState.cells.length === 0) {
    return { url: tab.url, title: tab.title, text: "", notebook: notebookState };
  }
  const selected = notebookState.cells.filter((c) => c.included !== false);
  return {
    url: tab.url,
    title: tab.title || notebookState.title,
    text: buildNotebookText(notebookState, selected),
    notebook: notebookState,
  };
}

function updateNbCheckedCount() {
  if (!notebookState || !Array.isArray(notebookState.cells)) {
    nbCheckedCount.textContent = "";
    return;
  }
  const total = notebookState.cells.length;
  const checked = notebookState.cells.filter((c) => c.included !== false).length;
  nbCheckedCount.textContent = `${checked}/${total} envoyées`;
}

// Rebuild the cell picker list from notebookState. Each cell gets a checkbox;
// only checked cells are sent to the model on the next question. The label
// shows the first source line so cells are recognizable without opening them.
function renderNotebookCells() {
  if (!notebookState || !Array.isArray(notebookState.cells)) {
    notebookCellsSummary.textContent = "Aucune cellule détectée sur cette page";
    notebookCellsList.innerHTML = "";
    updateNbCheckedCount();
    return;
  }
  const cells = notebookState.cells;
  const platformLabel = notebookState.platform !== "generic" ? ` · ${notebookState.platform}` : "";
  notebookCellsSummary.textContent = `Cellules détectées : ${cells.length}${platformLabel}`;
  notebookCellsList.innerHTML = "";
  for (const c of cells) {
    if (c.included === undefined) c.included = notebookScope !== "active" || c.active;
    const label = document.createElement("label");
    label.className = "nb-cell" + (c.active ? " active-cell" : "");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!c.included;
    cb.addEventListener("change", () => { c.included = cb.checked; updateNbCheckedCount(); });
    const num = document.createElement("span");
    num.className = "nb-num";
    num.textContent = "#" + c.index;
    const badge = document.createElement("span");
    badge.className = "nb-type nb-type-" + c.type;
    badge.textContent = c.type === "markdown" ? "md" : "py";
    const span = document.createElement("span");
    span.className = "nb-cell-label";
    const firstLine = (c.source.split("\n").find((l) => l.trim()) || "").trim();
    const excerpt = firstLine.length > 48 ? firstLine.slice(0, 48) + "…" : firstLine;
    const sizeK = Math.round(((c.source.length + c.output.length) / 1000) * 10) / 10;
    span.textContent = `${excerpt || "(vide)"} · ${sizeK}k car.`;
    if (firstLine) span.title = firstLine;
    label.appendChild(cb);
    label.appendChild(num);
    label.appendChild(badge);
    label.appendChild(span);
    notebookCellsList.appendChild(label);
  }
  updateNbCheckedCount();
}

nbCheckAll.addEventListener("click", () => {
  if (!notebookState) return;
  for (const c of notebookState.cells) c.included = true;
  renderNotebookCells();
});

nbUncheckAll.addEventListener("click", () => {
  if (!notebookState) return;
  for (const c of notebookState.cells) c.included = false;
  renderNotebookCells();
});

// Re-extract the notebook from the active tab and refresh the cell picker.
async function refreshNotebookCells(announce = true) {
  const ctx = await fetchNotebookContent();
  if (!announce || currentMode !== "notebook") return;
  if (ctx && ctx.notebook && ctx.notebook.cells.length) {
    addSystem(`Notebook rafraîchi : ${ctx.notebook.cells.length} cellule(s) détectée(s) (${ctx.notebook.platform}).`);
  } else {
    addSystem("Aucune cellule de notebook détectée sur l'onglet actif (Kaggle, Colab ou Jupyter attendu).");
  }
}

notebookOutputsToggle.addEventListener("change", async () => {
  notebookOutputsEnabled = notebookOutputsToggle.checked;
  await chrome.storage.local.set({ mistralNotebookOutputs: notebookOutputsEnabled });
});

notebookScopeSelect.addEventListener("change", async () => {
  notebookScope = notebookScopeSelect.value === "active" ? "active" : "all";
  await chrome.storage.local.set({ mistralNotebookScope: notebookScope });
  if (!notebookState) return;
  const anyActive = notebookState.cells.some((c) => c.active);
  // "active" scope with no detected active cell falls back to all cells so the
  // context is never empty.
  for (const c of notebookState.cells) {
    c.included = notebookScope === "active" ? (c.active || !anyActive) : true;
  }
  renderNotebookCells();
});

notebookRefreshBtn.addEventListener("click", () => refreshNotebookCells(true));

// ---- Mistral call (streamed) ----
// Builds the message array from the system prompt + the page context + the
// conversation history. The latest user question is already in `history`
// (pushed by send() before calling), so it must NOT be appended again here.
function buildMessages() {
  const isNotebookCtx = currentMode === "notebook" && !!(lastContext && lastContext.notebook);
  let sysContent = isNotebookCtx
    ? "Tu es un assistant spécialisé dans les notebooks Python (Kaggle, Google Colab, Jupyter). " +
      "L'utilisateur travaille dans un notebook ouvert dans son navigateur ; le contenu du notebook courant est fourni ci-dessous, cellule par cellule (code, et éventuellement sorties d'exécution). " +
      "Réponds en français, de façon claire et concise. " +
      "Quand tu proposes du code, présente-le dans un bloc prêt à être copié dans une cellule. " +
      "Quand une sortie contient une erreur, explique sa cause et propose un correctif. " +
      "Base-toi prioritairement sur le contenu du notebook fourni ; si l'information n'est pas présente, dis-le et réponds à partir de tes connaissances générales en le précisant."
    : "Tu es un assistant qui aide l'utilisateur à comprendre le contenu d'une page web ou d'une page de résultats de recherche. " +
      "Réponds en français, de façon claire et concise. " +
      "Base-toi principalement sur le contenu fourni ci-dessous (page courante). " +
      "Si l'information n'est pas présente, dis-le et réponds à partir de tes connaissances générales en le précisant.";

  // The user's page excerpt is attached to the user message it belongs to (see
  // below), so deictic references like "ce passage" or "cet autre passage"
  // stay unambiguous across turns, even when the selection changes mid-chat.
  sysContent +=
    "\n\nCertains messages de l'utilisateur contiennent un bloc « EXTRAIT SÉLECTIONNÉ » : " +
    "il s'agit du passage de la page que l'utilisateur a sélectionné pour poser CETTE question. " +
    "Ta réponse doit porter prioritairement sur cet extrait ; " +
    "utilise le reste du contenu de la page comme contexte pour l'expliquer ou le préciser.";

  if (isNotebookCtx && lastContext.text) {
    sysContent +=
      "\n\n" +
      `===== NOTEBOOK COURANT =====\n` +
      `${lastContext.text}\n` +
      `===== FIN DU NOTEBOOK =====`;
  } else if (lastContext && lastContext.text) {
    sysContent +=
      "\n\n" +
      `===== CONTENU DE LA PAGE COURANTE =====\n` +
      `Titre : ${lastContext.title || "(sans titre)"}\n` +
      `URL : ${lastContext.url || "(inconnue)"}\n` +
      `--------------------------------------\n` +
      `${lastContext.text}\n` +
      `======================================`;
  }

  const msgs = [{ role: "system", content: sysContent }];
  for (const m of history) {
    let content = m.content;
    // Each user message carries its own excerpt (captured at send time), so
    // the model always sees which passage a given question refers to.
    if (m.role === "user" && m.selection) {
      content +=
        "\n\n===== EXTRAIT SÉLECTIONNÉ SUR LA PAGE (par l'utilisateur, pour cette question) =====\n" +
        `${m.selection}\n` +
        "===== FIN DE L'EXTRAIT SÉLECTIONNÉ =====";
    }
    msgs.push({ role: m.role, content });
  }
  return msgs;
}

// Incremental parser for a chunked JSON body: either a single JSON object
// ({...}) or a streamed JSON array of objects ([{...},{...},...]) — the shape
// Gemini's streamGenerateContent actually returns (not SSE `data:` lines).
// push(text) returns every top-level value completed so far; flush() parses
// whatever remains at end of stream.
function makeJsonStreamParser() {
  let buf = "";
  let scanned = 0;  // buf indices below this have already been processed
  let depth = 0;
  let inString = false;
  let escape = false;
  let start = -1;   // index where the current top-level value begins
  let lastEnd = 0;  // index just past the last extracted value
  let arrayMode = false;
  function push(text) {
    buf += text;
    const out = [];
    for (let i = scanned; i < buf.length; i++) {
      const c = buf[i];
      if (inString) {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') { inString = true; continue; }
      if (c === "[") {
        if (depth === 0) { arrayMode = true; depth = 1; lastEnd = i + 1; }
        else depth++;
      } else if (c === "{") {
        if (depth === 0 || (arrayMode && depth === 1)) start = i;
        depth++;
      } else if (c === "}" || c === "]") {
        depth--;
        // In array mode an element closes when depth falls back to 1 (the
        // array itself sits at depth 1); a single top-level object closes
        // at depth 0.
        if (depth === (arrayMode ? 1 : 0) && start >= 0) {
          const raw = buf.slice(start, i + 1);
          try { out.push(JSON.parse(raw)); } catch (_) {}
          start = -1;
          lastEnd = i + 1;
        }
        if (depth < 0) depth = 0;
      }
    }
    scanned = buf.length;
    // Drop the consumed prefix: from `start` while a value is still being
    // received, otherwise from `lastEnd` (just past the last extracted value).
    const cut = start >= 0 ? start : lastEnd;
    buf = buf.slice(cut);
    scanned -= cut;
    if (start >= 0) start -= cut;
    lastEnd -= cut;
    return out;
  }
  push.flush = () => {
    const t = buf.trim();
    buf = "";
    if (!t || (t[0] !== "{" && t[0] !== "[")) return [];
    try {
      const v = JSON.parse(t);
      return Array.isArray(v) ? v : [v];
    } catch (_) {
      return [];
    }
  };
  return push;
}

// Reads a streaming response and calls onJson for each JSON value received.
// Two shapes are supported, detected from the first bytes: SSE lines
// (`data: {...}` — Mistral) and chunked JSON (single object or array of
// objects — Gemini streamGenerateContent).
async function readSseStream(res, onJson) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let mode = null; // "sse" | "json"
  let preBuf = "";
  let lineBuf = "";
  const jsonPush = makeJsonStreamParser();
  while (true) {
    const { value, done } = await reader.read();
    let text = decoder.decode(value, { stream: true });
    if (mode === null) {
      preBuf += text;
      const t = preBuf.trimStart();
      if (!t) {
        if (done) break;
        continue;
      }
      mode = t.startsWith("data:") ? "sse" : "json";
      text = preBuf;
      preBuf = "";
    }
    if (mode === "sse") {
      lineBuf += text;
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          onJson(JSON.parse(payload));
        } catch (_) {
          // ignore partial json
        }
      }
    } else {
      for (const item of jsonPush(text)) onJson(item);
    }
    if (done) break;
  }
  if (mode === "sse") {
    const trimmed = lineBuf.trim();
    if (trimmed.startsWith("data:")) {
      const payload = trimmed.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        try { onJson(JSON.parse(payload)); } catch (_) {}
      }
    }
  } else if (mode === "json") {
    const tail = decoder.decode();
    for (const item of jsonPush(tail)) onJson(item);
    for (const item of jsonPush.flush()) onJson(item);
  }
}

// Creates the assistant bubble plus the append helpers shared by the Mistral
// and Gemini streaming parsers (reasoning block + answer block).
function makeStreamSink() {
  const { thinkingEl, thinkingContent, answerEl } = addAssistantBubble();
  answerEl.innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
  let full = "";
  let thinking = "";
  let inThinking = false;

  // End the reasoning phase: reveal the block (if any trace was produced).
  function endThinking() {
    if (!inThinking) return;
    inThinking = false;
    if (thinking) {
      thinkingEl.hidden = false;
      thinkingContent.textContent = thinking;
    }
  }

  function appendAnswer(text) {
    if (!text) return;
    if (!full) answerEl.innerHTML = "";
    full += text;
    answerEl.innerHTML = renderMarkdown(full);
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  function appendThinking(text) {
    if (!text) return;
    if (!inThinking) {
      inThinking = true;
      thinkingEl.hidden = false;
    }
    thinking += text;
    thinkingContent.textContent = thinking;
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  return {
    endThinking,
    appendAnswer,
    appendThinking,
    finish() {
      endThinking();
      if (!full) answerEl.textContent = "(réponse vide)";
      return { answer: full, reasoning: thinking };
    },
  };
}

async function streamMistral(question) {
  const effort = reasoningEffortFor(currentModel, reasoningEnabled);
  // Any ON effort (high/medium/max) may emit a thinking chunk that counts
  // toward the completion budget, so give headroom whenever it is enabled.
  const useReasoning = reasoningEnabled;
  const body = {
    model: currentModel,
    messages: buildMessages(),
    stream: true,
    temperature: 0.3,
    // Reasoning tokens are produced before the answer and count toward the
    // completion budget, so give some headroom when enabled.
    max_tokens: useReasoning ? 8000 : 3000,
  };
  // Always send an explicit effort: reasoning-native models (mistral-large-4-0,
  // zai-glm-5-3) produce a thinking chunk even when the parameter is omitted.
  body.reasoning_effort = effort;

  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const err = await res.json();
      if (err && err.message) detail = err.message;
    } catch (_) {}
    if (res.status === 401) {
      addError("Clé API invalide ou expirée. Cliquez sur l'engrenage pour la mettre à jour.");
      openKeyDialog(true);
    } else {
      addError(`Erreur Mistral (${detail}). Réessayez.`);
    }
    return null;
  }

  const sink = makeStreamSink();

  await readSseStream(res, (json) => {
    const delta = json.choices?.[0]?.delta;

    // Typed reasoning chunks (reasoning_effort models, incl. GLM 5.3):
    // delta.content is either a string (answer phase) or a list of typed
    // chunks (ThinkChunk / TextChunk).
    const content = delta?.content;
    if (typeof content === "string") {
      sink.endThinking();
      sink.appendAnswer(content);
    } else if (Array.isArray(content)) {
      for (const chunk of content) {
        if (!chunk || typeof chunk !== "object") continue;
        if (chunk.type === "thinking" && Array.isArray(chunk.thinking)) {
          for (const inner of chunk.thinking) {
            if (inner && inner.type === "text" && inner.text) sink.appendThinking(inner.text);
          }
        } else if (chunk.type === "text" && chunk.text) {
          sink.endThinking();
          sink.appendAnswer(chunk.text);
        }
      }
    }

    // Legacy fallback: some models expose the trace as reasoning_content.
    if (delta?.reasoning_content) {
      sink.appendThinking(delta.reasoning_content);
    }
  });
  return sink.finish();
}

// ---- Gemini (Google AI Studio) call, streamed ----
// REST endpoint: POST /v1beta/models/{model}:streamGenerateContent?key=<geminiApiKey>
// Body: { systemInstruction: {parts:[{text}]},
//         contents: [{role: "user"|"model", parts: [{text}]}],
//         generationConfig: { temperature, maxOutputTokens, thinkingConfig } }
// The API key travels as the `key` query parameter (AI Studio convention).
// Streamed chunks: candidates[0].content.parts[] — parts flagged thought:true
// carry the reasoning trace, the others the answer.
async function streamGemini(question) {
  const url =
    `${GEMINI_API_BASE}/models/${currentModel}:streamGenerateContent` +
    `?key=${encodeURIComponent(geminiApiKey)}`;
  const msgs = buildMessages();
  const systemMsg = msgs.find((m) => m.role === "system");
  // Gemini roles are "user"/"model" and must alternate; the history built by
  // send() already alternates user/assistant, mapped here to user/model.
  const contents = msgs
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
  const generationConfig = {
    temperature: 0.3,
    // Thought tokens count toward the output budget: give headroom when the
    // reasoning toggle is on.
    maxOutputTokens: reasoningEnabled ? 8000 : 3000,
  };
  const thinkingConfig = thinkingConfigFor(currentModel, reasoningEnabled);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  const body = { contents, generationConfig };
  if (systemMsg) body.systemInstruction = { parts: [{ text: systemMsg.content }] };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const err = await res.json();
      if (err && err.error && err.error.message) detail = err.error.message;
    } catch (_) {}
    if (res.status === 401 || res.status === 403) {
      addError("Clé API Gemini invalide ou expirée. Menu Paramètres → « Clé API Gemini Google » pour la mettre à jour.");
      openKeyDialogFor("gemini", true);
    } else {
      addError(`Erreur Gemini (${detail}). Réessayez.`);
    }
    return null;
  }

  const sink = makeStreamSink();
  await readSseStream(res, (json) => {
    if (json.error) {
      // Some errors arrive as a 200 chunk carrying an `error` object.
      addError(`Erreur Gemini (${json.error.message || json.error.code || "inconnue"}). Réessayez.`);
      return;
    }
    const cand = json.candidates?.[0];
    const parts = cand?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (!part) continue;
        if (typeof part.text === "string" && part.text) {
          if (part.thought) sink.appendThinking(part.text);
          else {
            sink.endThinking();
            sink.appendAnswer(part.text);
          }
        } else if (typeof part.thoughtSummary === "string" && part.thoughtSummary) {
          sink.appendThinking(part.thoughtSummary);
        }
      }
    }
    // Legacy fallback: plain text directly on the candidate.
    if (typeof cand?.text === "string" && cand.text) {
      sink.endThinking();
      sink.appendAnswer(cand.text);
    }
  });
  return sink.finish();
}

// ---- Send ----
async function send() {
  if (inFlight) return;
  const question = promptInput.value.trim();
  if (!question) return;

  // Each provider has its own key: Gemini models need the AI Studio key.
  if (!apiKeyForModel(currentModel)) {
    openKeyDialogFor(isGeminiModel(currentModel) ? "gemini" : "mistral", false);
    return;
  }

  // Grab fresh page/notebook content and selection for this question.
  lastContext = currentMode === "notebook" ? await fetchNotebookContent() : await fetchPageContent();
  // Refresh currentSelection so it matches the page at send time.
  const selectionFresh = await pollSelectionOnce();

  setBusy(true);
  // Clear the welcome placeholder on the first message of a fresh chat.
  if (history.length === 0) chatEl.innerHTML = "";
  addUserMsg(question, currentSelection);
  // Snapshot the selection with the question: past turns keep their excerpt
  // (persisted with the conversation), so later deictic references resolve.
  history.push({ role: "user", content: question, selection: currentSelection || "" });
  promptInput.value = "";

  try {
    if (lastContext && lastContext.text && lastContext.notebook) {
      const lenK = Math.round(lastContext.text.length / 1000);
      const nCells = lastContext.notebook.cells.filter((c) => c.included !== false).length;
      addContextChip(`Notebook ${lastContext.notebook.platform} · ${nCells} cellule(s) · ${lenK}k car.`);
    } else if (lastContext && lastContext.text) {
      const lenK = Math.round(lastContext.text.length / 1000);
      addContextChip(`${lastContext.title || lastContext.url} · ${lenK}k car.`);
    } else {
      addContextChip(`${(lastContext && (lastContext.title || lastContext.url)) || "page inconnue"} · contenu indisponible`);
      addSystem("Aucun contenu de page détecté. Le modèle répondra sans contexte de page (page interne, ou contenu non encore chargé).");
    }
    if (!selectionFresh && currentSelection) {
      addSystem("Sélection non vérifiable sur la page (onglet inaccessible) : l'extrait joint à la question peut ne plus correspondre à la sélection actuelle.");
    }
    const result = isGeminiModel(currentModel)
      ? await streamGemini(question)
      : await streamMistral(question);
    if (result && result.answer) {
      history.push({
        role: "assistant",
        content: result.answer,
        reasoning: result.reasoning || "",
      });
      await syncCurrentConversation();
    } else {
      // Remove the unanswered user turn so retry is clean.
      history.pop();
    }
  } catch (err) {
    addError("Échec réseau. Vérifiez votre connexion et réessayez.");
    console.error(err);
    history.pop();
  } finally {
    setBusy(false);
    promptInput.focus();
  }
}

sendBtn.addEventListener("click", send);
promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
promptInput.addEventListener("input", () => {
  promptInput.style.height = "auto";
  promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + "px";
});

// ---- Init ----
(async function init() {
  await loadSettings();
  await loadConversations();
  await loadTranscriptions();
  // Start on a fresh conversation by default (previous context may be stale).
  currentConvId = null;
  history = [];
  if (!apiKey && !geminiApiKey) {
    addSystem("Bienvenue dans Web AI Assistant. Ajoutez votre clé API (Mistral ou Gemini) via le menu Paramètres pour commencer.");
    openKeyDialog(false);
  } else {
    addSystem("Nouvelle conversation. Posez une question sur la page courante.");
  }
  // STT welcome message.
  addSTTStatus(
    "Lancez la lecture de la vidéo dans l'onglet actif, puis cliquez sur « Démarrer » pour enregistrer son audio et le transcrire."
  );
  // Mirror the active tab's text selection in the preview box while open
  // (chat and notebook modes).
  if (currentMode !== "stt") startSelectionPolling();
  if (currentMode === "notebook") refreshNotebookCells(false);
})();

// Stop polling when the side panel is closed/unloaded.
window.addEventListener("pagehide", () => {
  stopSelectionPolling();
  if (isRecording) stopRecording();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopSelectionPolling();
  } else if (currentMode !== "stt") {
    startSelectionPolling();
  }
});
