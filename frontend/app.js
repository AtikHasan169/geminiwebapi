(() => {
  const DEFAULT_PROMPT = `Extract all visible text and structured fields from the provided image(s) into clean JSON.

Rules:
- Preserve exact Bengali and English names from printed fields (ignore handwritten signatures).
- Convert all ID numbers and dates to English digits (0-9), with spaces removed from ID numbers.
- Format all dates as DD-MM-YYYY.
- Return ONLY valid JSON with no markdown explanation.`;

  const MAX_DIMENSION = 1600;
  const JPEG_QUALITY = 0.8;
  const MAX_TOTAL_BYTES = 4_500_000;
  const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

  const state = {
    view: "test",
    authRequired: false,
    authenticated: true,
    adminToken: null,
    activeTab: "python",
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
    cookieForm: document.getElementById("cookie-form"),
    psidInput: document.getElementById("psid-input"),
    psidtsInput: document.getElementById("psidts-input"),
    cookieFeedback: document.getElementById("cookie-feedback"),
    snippetPre: document.getElementById("snippet-pre"),
    copySnippetBtn: document.getElementById("copy-snippet-btn"),
  };

  function compressImage(file) {
    return new Promise((resolve, reject) => {
      if (!ALLOWED_TYPES.has(file.type)) {
        reject(new Error(`Unsupported image type: ${file.type || "unknown"}`));
        return;
      }
      const img = new Image();
      const objectUrl = URL.createObjectURL(file);
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
            if (width >= height) {
              height = Math.round((height * MAX_DIMENSION) / width);
              width = MAX_DIMENSION;
            } else {
              width = Math.round((width * MAX_DIMENSION) / height);
              height = MAX_DIMENSION;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          canvas.getContext("2d").drawImage(img, 0, 0, width, height);
          canvas.toBlob(
            (blob) => {
              URL.revokeObjectURL(objectUrl);
              if (!blob) {
                reject(new Error("Compression failed."));
                return;
              }
              resolve({ blob, previewUrl: URL.createObjectURL(blob), size: blob.size });
            },
            "image/jpeg",
            JPEG_QUALITY
          );
        } catch (err) {
          URL.revokeObjectURL(objectUrl);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("Could not decode image."));
      };
      img.src = objectUrl;
    });
  }

  async function addFiles(fileList) {
    els.testError.classList.add("hidden");
    for (const file of Array.from(fileList || [])) {
      try {
        state.files.push(await compressImage(file));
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
      label.textContent = `#${idx + 1} · ${Math.round(item.size / 1024)}KB`;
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
    els.testPayloadMeta.textContent = `${state.files.length} file${state.files.length === 1 ? "" : "s"} · ${Math.round(total / 1024)} KB / 4,500 KB`;
  }

  function buildSnippet(tab) {
    const endpoint = `${window.location.origin}/api/generate`;
    if (tab === "python") {
      return `import requests\n\nresp = requests.post(\n    "${endpoint}",\n    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},\n    data={"prompt": "Describe this image", "model": "pro"},\n    files=[("files", ("image.jpg", open("image.jpg", "rb"), "image/jpeg"))],\n    timeout=90,\n)\nresp.raise_for_status()\nprint(resp.json()["text"])`;
    }
    if (tab === "curl-img") {
      return `curl -X POST "${endpoint}" \\\n  -H "Authorization: Bearer YOUR_APP_PASSWORD" \\\n  -F "prompt=Extract text from this photo" \\\n  -F "model=pro" \\\n  -F "files=@photo.jpg"`;
    }
    return `curl -X POST "${endpoint}" \\\n  -H "Authorization: Bearer YOUR_APP_PASSWORD" \\\n  -F "prompt=Summarize this topic in 3 bullet points" \\\n  -F "model=pro"`;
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
    } else if (data.source === "admin_store") {
      els.cookieStatusText.textContent = "Encrypted Store · Active";
    } else {
      els.cookieStatusText.textContent = "Env Fallback · Active";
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
    if (total > MAX_TOTAL_BYTES) {
      els.testError.textContent = "Total upload payload exceeds 4.5 MB limit.";
      els.testError.classList.remove("hidden");
      return;
    }

    state.running = true;
    els.runTestBtn.disabled = true;
    els.runTestBtn.textContent = "Running Extraction...";
    els.testError.classList.add("hidden");
    els.testEmpty.classList.add("hidden");

    try {
      const form = new FormData();
      form.append("prompt", prompt);
      form.append("model", "pro");
      state.files.forEach((f, idx) => form.append("files", f.blob, `image_${idx + 1}.jpg`));

      const headers = adminHeaders();
      if (!state.adminToken && state.authRequired && !state.authenticated && els.testApiKey.value.trim()) {
        headers["X-API-Key"] = els.testApiKey.value.trim();
      }

      const res = await fetch("/api/generate", { method: "POST", headers, body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.detail || `Request failed (${res.status}).`);
      }
      els.testOutputMeta.textContent = `Model: ${body.model || "pro"}`;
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
    try {
      const res = await fetch("/api/auth/status");
      const data = await res.json();
      state.authRequired = Boolean(data.authRequired);
      state.authenticated = Boolean(data.authenticated);
    } catch {
      // Keep open default
    }
    renderView();
  }

  els.navTestBtn.addEventListener("click", () => {
    state.view = "test";
    renderView();
  });
  els.navAdminBtn.addEventListener("click", () => {
    state.view = "admin";
    renderView();
  });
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
    const res = await fetch("/api/admin/cookies", {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        secure_1psid: els.psidInput.value,
        secure_1psidts: els.psidtsInput.value,
      }),
    });
    if (res.status === 401) {
      state.adminToken = null;
      state.authenticated = false;
      renderView();
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      els.cookieFeedback.textContent = body.detail || "Failed to save cookies.";
      els.cookieFeedback.className = "alert-error";
      return;
    }
    els.psidInput.value = "";
    els.psidtsInput.value = "";
    els.cookieFeedback.textContent = "Cookies encrypted to disk and Gemini client reset.";
    els.cookieFeedback.className = "alert-ok";
    refreshCookieStatus();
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
