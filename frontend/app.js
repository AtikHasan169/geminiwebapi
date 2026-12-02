(() => {
  const DEFAULT_PROMPT = `Extract all visible text and structured fields from the provided image(s) into clean JSON.

Rules:
- Preserve exact Bengali and English names from printed fields (ignore handwritten signatures).
- Convert all ID numbers and dates to English digits (0-9), with spaces removed from ID numbers.
- Format all dates as DD-MM-YYYY.
- Return ONLY valid JSON with no markdown explanation.`;

  const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

  function formatByteCount(bytes) {
    if (bytes >= 1_000_000) {
      const mb = bytes / 1_000_000;
      return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
    }
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  const state = {
    view: "test",
    authRequired: false,
    authenticated: true,
    adminToken: null,
    activeTab: "python",
    cookieMode: "header",
    maxUploadBytes: 20_000_000,
    maxSingleFileBytes: 20_000_000,
    files: [],
    running: false,
  };

  function adminHeaders(extra = {}) {
    return state.adminToken ? { ...extra, "X-Admin-Token": state.adminToken } : extra;
  }

  const els = {
    navTestBtn: document.getElementById("nav-test-btn"),
    navAdminBtn: document.getElementById("nav-admin-btn"),
    themeBtn: document.getElementById("theme-btn"),
    logoutBtn: document.getElementById("logout-btn"),
    primaryActionBtn: document.getElementById("primary-action-btn"),
    testView: document.getElementById("test-view"),
    adminView: document.getElementById("admin-view"),
    testModel: document.getElementById("test-model"),
    refreshModelsBtn: document.getElementById("refresh-models-btn"),
    testThinking: document.getElementById("test-thinking"),
    testJsonMode: document.getElementById("test-json-mode"),
    testPrompt: document.getElementById("test-prompt"),
    resetPromptBtn: document.getElementById("reset-prompt-btn"),
    testDropzone: document.getElementById("test-dropzone"),
    testFileInput: document.getElementById("test-file-input"),
    testPreviewGrid: document.getElementById("test-preview-grid"),
    testPayloadMeta: document.getElementById("test-payload-meta"),
    testApiKeyWrap: document.getElementById("test-api-key-wrap"),
    testApiKey: document.getElementById("test-api-key"),
    runTestBtn: document.getElementById("run-test-btn"),
    testError: document.getElementById("test-error"),
    testOutputMeta: document.getElementById("test-output-meta"),
    testOutputPre: document.getElementById("test-output-pre"),
    testEmpty: document.getElementById("test-empty"),
    copyOutputBtn: document.getElementById("copy-output-btn"),
    loginGate: document.getElementById("login-gate"),
    loginForm: document.getElementById("login-form"),
    loginPassword: document.getElementById("login-password"),
    loginError: document.getElementById("login-error"),
    adminShell: document.getElementById("admin-shell"),
    cookieStatusText: document.getElementById("cookie-status-text"),
    modeHeaderBtn: document.getElementById("mode-header-btn"),
    modePairBtn: document.getElementById("mode-pair-btn"),
    headerFields: document.getElementById("header-fields"),
    pairFields: document.getElementById("pair-fields"),
    cookieHeaderInput: document.getElementById("cookie-header-input"),
    cookieForm: document.getElementById("cookie-form"),
    psidInput: document.getElementById("psid-input"),
    psidtsInput: document.getElementById("psidts-input"),
    authUserInput: document.getElementById("auth-user-input"),
    cookieFeedback: document.getElementById("cookie-feedback"),
    epassportStatusText: document.getElementById("epassport-status-text"),
    epassportWarning: document.getElementById("epassport-warning"),
    epassportForm: document.getElementById("epassport-form"),
    epassportRefreshToken: document.getElementById("epassport-refresh-token"),
    epassportPhone: document.getElementById("epassport-phone"),
    epassportCheckKey: document.getElementById("epassport-check-key"),
    epassportNote: document.getElementById("epassport-note"),
    epassportFeedback: document.getElementById("epassport-feedback"),
    epassportResetBtn: document.getElementById("epassport-reset-btn"),
    snippetPre: document.getElementById("snippet-pre"),
    copySnippetBtn: document.getElementById("copy-snippet-btn"),
  };

  function stageOriginalImage(file) {
    if (!ALLOWED_TYPES.has(file.type)) {
      throw new Error(`Unsupported image type: ${file.type || "unknown"}`);
    }
    if (file.size > state.maxSingleFileBytes) {
      throw new Error(
        `"${file.name || "image"}" (${formatByteCount(file.size)}) exceeds the ${formatByteCount(state.maxSingleFileBytes)} limit.`
      );
    }
    return {
      file,
      name: file.name || "image.jpg",
      previewUrl: URL.createObjectURL(file),
      size: file.size,
    };
  }

  async function addFiles(fileList) {
    els.testError.classList.add("hidden");
    for (const file of Array.from(fileList || [])) {
      try {
        state.files.push(stageOriginalImage(file));
      } catch (err) {
        els.testError.textContent = err.message || "Failed to process image.";
        els.testError.classList.remove("hidden");
      }
    }
    renderPreviews();
  }

  function renderPreviews() {
    els.testPreviewGrid.innerHTML = "";
    state.files.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = "preview-card";
      const img = document.createElement("img");
      img.src = item.previewUrl;
      img.alt = `Image ${idx + 1}`;
      const foot = document.createElement("div");
      foot.className = "preview-foot";
      const label = document.createElement("span");
      label.className = "mono";
      label.textContent = `#${idx + 1} · ${formatByteCount(item.size)}`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-mini";
      btn.textContent = "×";
      btn.onclick = () => {
        URL.revokeObjectURL(item.previewUrl);
        state.files.splice(idx, 1);
        renderPreviews();
      };
      foot.append(label, btn);
      card.append(img, foot);
      els.testPreviewGrid.append(card);
    });
    const total = state.files.reduce((sum, f) => sum + f.size, 0);
    els.testPayloadMeta.textContent = `${state.files.length} file${state.files.length === 1 ? "" : "s"} · ${formatByteCount(total)} / ${formatByteCount(state.maxUploadBytes)}`;
  }

  function buildSnippet(tab) {
    const origin = window.location.origin;
    const generateUrl = `${origin}/api/generate`;
    const openaiBase = `${origin}/v1`;
    if (tab === "python") {
      return `import requests\n\nresp = requests.post(\n    "${generateUrl}",\n    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},\n    data={"prompt": "Describe this image", "model": "gemini-auto", "json_mode": "true"},\n    files=[("files", ("image.jpg", open("image.jpg", "rb"), "image/jpeg"))],\n    timeout=90,\n)\nresp.raise_for_status()\nprint(resp.json()["text"])`;
    }
    if (tab === "openai") {
      return `from openai import OpenAI\n\nclient = OpenAI(base_url="${openaiBase}", api_key="YOUR_APP_PASSWORD")\nresp = client.chat.completions.create(\n    model="gemini-auto",\n    messages=[{"role": "user", "content": "Return JSON with status=ok"}],\n    response_format={"type": "json_object"},\n)\nprint(resp.choices[0].message.content)`;
    }
    if (tab === "claude") {
      return `import anthropic\n\nclient = anthropic.Anthropic(base_url="${origin}", api_key="YOUR_APP_PASSWORD")\nmsg = client.messages.create(\n    model="gemini-auto",\n    max_tokens=1024,\n    messages=[{"role": "user", "content": "Hello from Claude SDK!"}],\n)\nprint(msg.content[0].text)`;
    }
    return `curl -X POST "${origin}/v1beta/models/gemini-auto:generateContent" \\\n  -H "x-goog-api-key: YOUR_APP_PASSWORD" \\\n  -H "Content-Type: application/json" \\\n  -d '{"contents":[{"role":"user","parts":[{"text":"Hello Gemini Native!"}]}]}'`;
  }

  function setCookieMode(mode) {
    state.cookieMode = mode;
    const isHeader = mode === "header";
    els.modeHeaderBtn.classList.toggle("active", isHeader);
    els.modePairBtn.classList.toggle("active", !isHeader);
    els.headerFields.classList.toggle("hidden", !isHeader);
    els.pairFields.classList.toggle("hidden", isHeader);
  }

  async function refreshModels(force = false) {
    try {
      const res = await fetch(force ? "/api/models?refresh=1" : "/api/models");
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.models) && data.models.length > 0) {
        const current = els.testModel.value;
        els.testModel.innerHTML = "";
        data.models.forEach((m) => {
          const opt = document.createElement("option");
          opt.value = m.id;
          opt.textContent = `${m.id} — ${m.displayName}`;
          els.testModel.append(opt);
        });
        if (data.models.some((m) => m.id === current)) {
          els.testModel.value = current;
        }
      }
    } catch {
      // Keep default options
    }
  }

  function renderView() {
    const isTest = state.view === "test";
    els.testView.classList.toggle("hidden", !isTest);
    els.adminView.classList.toggle("hidden", isTest);
    els.navTestBtn.classList.toggle("active", isTest);
    els.navAdminBtn.classList.toggle("active", !isTest);
    els.primaryActionBtn.textContent = isTest ? "Clear Test" : "Clear Cookies";

    const needsKeyInTest = state.authRequired && !state.authenticated;
    els.testApiKeyWrap.classList.toggle("hidden", !needsKeyInTest);
    els.logoutBtn.classList.toggle("hidden", !(state.authRequired && state.authenticated));

    if (!isTest) {
      if (needsKeyInTest) {
        els.loginGate.classList.remove("hidden");
        els.adminShell.classList.add("hidden");
      } else {
        els.loginGate.classList.add("hidden");
        els.adminShell.classList.remove("hidden");
        refreshCookieStatus();
        refreshEpassportStatus();
      }
    }
  }

  async function refreshCookieStatus() {
    const res = await fetch("/api/admin/cookies", { headers: adminHeaders() });
    if (res.status === 401) {
      state.adminToken = null;
      state.authenticated = false;
      renderView();
      return;
    }
    if (!res.ok) {
      els.cookieStatusText.textContent = "Unavailable";
      return;
    }
    const data = await res.json();
    if (!data.configured) {
      els.cookieStatusText.textContent = "Not configured";
    } else {
      const parts = [
        data.source === "admin_store" ? "Encrypted Store" : "Env Fallback",
        data.mode === "header" ? "Header" : "Pair",
        data.authUser ? `/u/${data.authUser}` : null,
        data.fingerprint ? `#${data.fingerprint}` : null,
      ].filter(Boolean);
      els.cookieStatusText.textContent = parts.join(" · ");
    }
  }

  function renderEpassportStatus(data) {
    const parts = [
      data.configured ? "Configured" : "Not configured",
      data.has_refresh_token
        ? `token: ${data.refresh_token_source || "saved"}`
        : "token: not saved",
      data.has_check_key ? "check key: set" : "check key: not set",
      data.encryption_on ? "encryption on" : "encryption off",
    ];
    els.epassportStatusText.textContent = parts.join(" · ");
    els.epassportPhone.value = data.phone || "";
    els.epassportRefreshToken.placeholder = data.has_refresh_token
      ? `Saved (${data.refresh_token_source || "saved"}) — leave blank to keep`
      : "Not saved";
    els.epassportCheckKey.placeholder = data.has_check_key
      ? `Saved (${data.check_key_source || "saved"}) — leave blank to keep`
      : "Not saved";
    els.epassportNote.textContent =
      (data.encryption_on
        ? "Encryption on (EPASSPORT_STATE_SECRET): stored config and token state are encrypted at rest. "
        : "Encryption off: without EPASSPORT_STATE_SECRET (same value in both projects) stored config and token state are plain in your MongoDB. ") +
      "Leave the refresh token or check key blank to keep the saved value; Reset clears all e-Passport config and token state.";
    let warning = "";
    if (!data.mongo_configured) {
      warning =
        "MONGODB_URI is not set. Set the same MONGODB_URI in Railway in both gateway projects, then save the e-Passport config here.";
    } else if (data.mongo_reachable === false) {
      warning = "MongoDB is unreachable, so e-Passport config cannot be loaded or saved right now.";
    } else if (data.error) {
      warning = data.error;
    }
    els.epassportWarning.textContent = warning;
    els.epassportWarning.classList.toggle("hidden", !warning);
  }

  async function refreshEpassportStatus() {
    try {
      const res = await fetch("/api/admin/epassport", { headers: adminHeaders() });
      if (res.status === 401) {
        state.adminToken = null;
        state.authenticated = false;
        renderView();
        return;
      }
      if (!res.ok) {
        els.epassportStatusText.textContent = "Unavailable";
        return;
      }
      renderEpassportStatus(await res.json());
    } catch {
      els.epassportStatusText.textContent = "Unavailable";
    }
  }

  async function runTestExtraction() {
    if (state.running) return;
    const prompt = els.testPrompt.value.trim();
    if (!prompt) {
      els.testError.textContent = "Prompt cannot be empty.";
      els.testError.classList.remove("hidden");
      return;
    }
    const total = state.files.reduce((sum, f) => sum + f.size, 0);
    if (total > state.maxUploadBytes) {
      els.testError.textContent = `Total upload payload exceeds ${formatByteCount(state.maxUploadBytes)} limit.`;
      els.testError.classList.remove("hidden");
      return;
    }

    state.running = true;
    els.runTestBtn.disabled = true;
    els.runTestBtn.textContent = "Running & Auto-Deleting Chat...";
    els.testError.classList.add("hidden");
    els.testEmpty.classList.add("hidden");

    try {
      const form = new FormData();
      form.append("prompt", prompt);
      form.append("model", els.testModel.value || "gemini-auto");
      form.append("thinking", els.testThinking.checked ? "true" : "false");
      form.append("json_mode", els.testJsonMode.checked ? "true" : "false");
      state.files.forEach((f) => form.append("files", f.file, f.name));

      const headers = adminHeaders();
      if (!state.adminToken && state.authRequired && !state.authenticated && els.testApiKey.value.trim()) {
        headers["X-API-Key"] = els.testApiKey.value.trim();
      }

      const res = await fetch("/api/generate", { method: "POST", headers, body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.detail || `Request failed (${res.status}).`);
      }
      els.testOutputMeta.textContent = `Model: ${body.model || els.testModel.value} · Auto-deleted`;
      els.testOutputPre.textContent = body.text || "";
      els.testOutputPre.classList.remove("hidden");
      els.copyOutputBtn.classList.remove("hidden");
    } catch (err) {
      els.testError.textContent = err.message || "Extraction failed.";
      els.testError.classList.remove("hidden");
    } finally {
      state.running = false;
      els.runTestBtn.disabled = false;
      els.runTestBtn.textContent = "Test Extraction";
    }
  }

  function clearTest() {
    state.files.forEach((f) => URL.revokeObjectURL(f.previewUrl));
    state.files = [];
    renderPreviews();
    els.testPrompt.value = DEFAULT_PROMPT;
    els.testError.classList.add("hidden");
    els.testOutputPre.classList.add("hidden");
    els.copyOutputBtn.classList.add("hidden");
    els.testEmpty.classList.remove("hidden");
    els.testOutputMeta.textContent = "Response from POST /api/generate will appear here";
  }

  async function init() {
    els.testPrompt.value = DEFAULT_PROMPT;
    els.snippetPre.textContent = buildSnippet(state.activeTab);
    setCookieMode("header");
    try {
      const [authRes, healthRes] = await Promise.all([
        fetch("/api/auth/status"),
        fetch("/api/health").catch(() => null),
      ]);
      const data = await authRes.json();
      state.authRequired = Boolean(data.authRequired);
      state.authenticated = Boolean(data.authenticated);
      if (healthRes && healthRes.ok) {
        const health = await healthRes.json().catch(() => null);
        if (health && typeof health.maxUploadBytes === "number" && health.maxUploadBytes > 0) {
          state.maxUploadBytes = health.maxUploadBytes;
        }
        if (health && typeof health.maxSingleFileBytes === "number" && health.maxSingleFileBytes > 0) {
          state.maxSingleFileBytes = health.maxSingleFileBytes;
        }
      }
    } catch {
      // Keep open default
    }
    renderPreviews();
    renderView();
    refreshModels(false);
  }

  els.navTestBtn.addEventListener("click", () => {
    state.view = "test";
    renderView();
  });
  els.navAdminBtn.addEventListener("click", () => {
    state.view = "admin";
    renderView();
  });
  els.modeHeaderBtn.addEventListener("click", () => setCookieMode("header"));
  els.modePairBtn.addEventListener("click", () => setCookieMode("pair"));
  els.refreshModelsBtn.addEventListener("click", () => refreshModels(true));
  els.resetPromptBtn.addEventListener("click", () => {
    els.testPrompt.value = DEFAULT_PROMPT;
  });
  els.testDropzone.addEventListener("click", () => els.testFileInput.click());
  els.testFileInput.addEventListener("change", (e) => {
    addFiles(e.target.files);
    e.target.value = "";
  });
  els.testDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.testDropzone.classList.add("dragover");
  });
  els.testDropzone.addEventListener("dragleave", () => els.testDropzone.classList.remove("dragover"));
  els.testDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.testDropzone.classList.remove("dragover");
    addFiles(e.dataTransfer.files);
  });
  window.addEventListener("paste", (e) => {
    if (state.view !== "test") return;
    const files = [];
    for (const item of e.clipboardData?.items || []) {
      if (item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) addFiles(files);
  });

  els.runTestBtn.addEventListener("click", runTestExtraction);
  els.copyOutputBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(els.testOutputPre.textContent || "").then(() => {
      els.copyOutputBtn.textContent = "Copied!";
      setTimeout(() => {
        els.copyOutputBtn.textContent = "Copy Output";
      }, 1500);
    });
  });

  els.primaryActionBtn.addEventListener("click", async () => {
    if (state.view === "test") {
      clearTest();
    } else {
      const res = await fetch("/api/admin/cookies", { method: "DELETE", headers: adminHeaders() });
      if (res.status === 401) {
        state.adminToken = null;
        state.authenticated = false;
        renderView();
        return;
      }
      if (res.ok) {
        els.cookieFeedback.textContent = "Cleared stored runtime cookies.";
        els.cookieFeedback.className = "alert-ok";
        refreshCookieStatus();
        refreshModels(true);
      }
    }
  });

  els.loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    els.loginError.classList.add("hidden");
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: els.loginPassword.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      els.loginPassword.value = "";
      state.adminToken = body.adminToken || null;
      state.authenticated = true;
      renderView();
    } else {
      els.loginError.textContent = body.detail || "Invalid password.";
      els.loginError.classList.remove("hidden");
    }
  });

  els.logoutBtn.addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST", headers: adminHeaders() });
    state.adminToken = null;
    state.authenticated = false;
    renderView();
  });

  els.cookieForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload =
      state.cookieMode === "header"
        ? {
            mode: "header",
            cookie_header: els.cookieHeaderInput.value.trim(),
            auth_user: els.authUserInput.value.trim(),
          }
        : {
            mode: "pair",
            secure_1psid: els.psidInput.value.trim(),
            secure_1psidts: els.psidtsInput.value.trim(),
            auth_user: els.authUserInput.value.trim(),
          };
    const res = await fetch("/api/admin/cookies", {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      state.adminToken = null;
      state.authenticated = false;
      renderView();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      els.cookieFeedback.textContent = body.detail || "Failed to validate and save cookies.";
      els.cookieFeedback.className = "alert-error";
      return;
    }
    els.cookieHeaderInput.value = "";
    els.psidInput.value = "";
    els.psidtsInput.value = "";
    els.cookieFeedback.textContent = "Validated session, encrypted to disk, and refreshed models.";
    els.cookieFeedback.className = "alert-ok";
    refreshCookieStatus();
    refreshModels(true);
  });

  els.epassportForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    // Phone is always sent (prefilled); secret fields are sent only
    // when typed, so leaving them blank keeps the saved value.
    const payload = { phone: els.epassportPhone.value.trim() };
    if (els.epassportRefreshToken.value.trim()) {
      payload.refresh_token = els.epassportRefreshToken.value.trim();
    }
    if (els.epassportCheckKey.value.trim()) {
      payload.check_key = els.epassportCheckKey.value.trim();
    }
    const res = await fetch("/api/admin/epassport", {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      state.adminToken = null;
      state.authenticated = false;
      renderView();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      els.epassportFeedback.textContent =
        body.error || body.detail || "Failed to save e-Passport config.";
      els.epassportFeedback.className = "alert-error";
      return;
    }
    els.epassportRefreshToken.value = "";
    els.epassportCheckKey.value = "";
    renderEpassportStatus(body);
    els.epassportFeedback.textContent = "Saved e-Passport config.";
    els.epassportFeedback.className = "alert-ok";
  });

  els.epassportResetBtn.addEventListener("click", async () => {
    if (!window.confirm("Reset e-Passport config and token state? The refresh token, phone and check key saved in the panel will be cleared.")) {
      return;
    }
    const res = await fetch("/api/admin/epassport/reset", {
      method: "POST",
      headers: adminHeaders(),
    });
    if (res.status === 401) {
      state.adminToken = null;
      state.authenticated = false;
      renderView();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      els.epassportFeedback.textContent =
        body.error || body.detail || "Failed to reset e-Passport config.";
      els.epassportFeedback.className = "alert-error";
      return;
    }
    els.epassportRefreshToken.value = "";
    els.epassportCheckKey.value = "";
    renderEpassportStatus(body);
    els.epassportFeedback.textContent = "Cleared e-Passport config and token state.";
    els.epassportFeedback.className = "alert-ok";
  });

  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.getAttribute("data-tab");
      document.querySelectorAll("[data-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      els.snippetPre.textContent = buildSnippet(state.activeTab);
    });
  });

  els.copySnippetBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(els.snippetPre.textContent || "").then(() => {
      els.copySnippetBtn.textContent = "Copied!";
      setTimeout(() => {
        els.copySnippetBtn.textContent = "Copy Snippet";
      }, 1500);
    });
  });

  els.themeBtn.addEventListener("click", () => {
    const dark = document.documentElement.classList.toggle("dark");
    els.themeBtn.textContent = dark ? "Light Mode" : "Dark Mode";
  });

  init();
})();
