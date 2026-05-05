// ==UserScript==
// @name         Grok Files - Bulk Download SSV 2.0
// @namespace    serg_weblife4us
// @version      0.2.0
// @description  Bulk-downloads items from https://grok.com/files via direct media URLs
// @match        https://grok.com/files*
// @run-at       document-start
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      assets.grok.com
// ==/UserScript==

(() => {
  "use strict";

  const CFG = {
    stepDelayMs: 1200,
    scrollIdlePassesToStop: 4,
    downloadTimeoutMs: 120000,
    deleteStepDelayMs: 50,
    dialogWaitMs: 2500,
    deleteWaitMs: 1500,
    maxDeleteRetries: 2,
  };

  const S = {
    running: false,
    stopRequested: false,
    dryRun: true,
    deleteAfterDL: false,
    startFrom: 1,
    currentFileNum: 0,
    totalSeen: 0,
    processed: new Set(),
    countTried: 0,
    countDownloaded: 0,
    countSkipped: 0,
    countFailed: 0,
    countDeleted: 0,
    lastStatus: "",
    userId: null,
    fileMetadata: new Map(),
    lastDeleteSignals: new Map(),
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const now = () => new Date().toISOString().replace("T", " ").replace("Z", "");
  const log = (...a) => console.log("[GrokBulkDownload]", ...a);

  function setStatus(msg) {
    S.lastStatus = msg;
    const el = document.getElementById("gbdl_status");
    if (el) el.textContent = msg;
    log(msg);
  }

  function extractFileIdFromHref(href) {
    if (!href) return null;
    const m = String(href).match(/[?&]file=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    return m ? m[1] : null;
  }

  function getFileName(row) {
    if (!row || !row.li) return row && row.fileId ? row.fileId : "unknown";
    const value =
      (row.a && (row.a.getAttribute("title") || row.a.getAttribute("aria-label"))) ||
      (row.a && (row.a.innerText || row.a.textContent)) ||
      (row.li.innerText || row.li.textContent) ||
      row.fileId;
    return String(value)
      .replace(/\b(delete file|download file|delete|download)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim() || row.fileId;
  }

  // -------------------------------------------------------
  // userId detection
  // -------------------------------------------------------
  function detectUserIdFromPage() {
    const patterns = [
      ...Array.from(document.querySelectorAll('img[src*="/users/"]')).map((e) => e.src),
      ...Array.from(document.querySelectorAll('video[src*="/users/"]')).map((e) => e.src),
      ...Array.from(document.querySelectorAll('source[src*="/users/"]')).map((e) => e.src),
      ...Array.from(document.querySelectorAll('[poster*="/users/"]')).map((e) => e.getAttribute("poster")),
      ...Array.from(document.querySelectorAll('[style*="/users/"]')).map((e) => e.getAttribute("style")),
    ];

    for (const s of patterns) {
      const m = String(s).match(/\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
      if (m) return m[1];
    }

    const bodyText = document.body ? document.body.innerHTML : "";
    const m = bodyText.match(/\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
    return m ? m[1] : null;
  }

  function extractMetadataFromResponse(data) {
    if (!data) return;
    const items = Array.isArray(data)
      ? data
      : data.items || data.data || data.results || (data.mediaUrl ? [data] : []);

    for (const item of items) {
      if (!item || typeof item !== "object") continue;

      if (item.userId && !S.userId) {
        S.userId = item.userId;
        log("Captured userId from API:", S.userId);
        updateUserIdDisplay();
      }

      const id = item.id || item.fileId;
      if (id && item.mediaUrl) {
        S.fileMetadata.set(id, {
          mediaUrl: item.mediaUrl,
          mimeType: item.mimeType || "",
          mediaType: item.mediaType || "",
          prompt: item.prompt || "",
        });
      }
    }
  }

  function captureUuidFromUrl(url) {
    const m = String(url).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    return m ? m[1] : null;
  }

  function patchFetch() {
    const orig = window.fetch;
    if (typeof orig !== "function") return;

    window.fetch = async function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = (init && init.method) ? String(init.method).toUpperCase() : "GET";
      const res = await orig.apply(this, arguments);
      try {
        if (/\/(media|files|file|posts)/i.test(url)) {
          const clone = res.clone();
          clone
            .json()
            .then(extractMetadataFromResponse)
            .catch(() => {});
        }
        const uuid = captureUuidFromUrl(url);
        if (uuid && (method === "DELETE" || /\/files\b/i.test(url))) {
          S.lastDeleteSignals.set(uuid, {
            ok: !!res && res.ok, ts: Date.now(), url, status: res ? res.status : 0,
          });
        }
      } catch (e) {
        /* ignore */
      }
      return res;
    };
  }

  function patchXHR() {
    const X = window.XMLHttpRequest;
    if (!X) return;
    const origOpen = X.prototype.open;
    const origSend = X.prototype.send;

    X.prototype.open = function (method, url) {
      this.__gbdl_method = method ? String(method).toUpperCase() : "GET";
      this.__gbdl_url = url || "";
      return origOpen.apply(this, arguments);
    };

    X.prototype.send = function () {
      this.addEventListener("loadend", () => {
        try {
          const url = this.__gbdl_url || "";
          const method = this.__gbdl_method || "GET";
          if (/\/(media|files|file|posts)/i.test(url) && this.status >= 200 && this.status < 300) {
            const text = this.responseText || "";
            if (text.startsWith("{") || text.startsWith("[")) {
              extractMetadataFromResponse(JSON.parse(text));
            }
          }
          const uuid = captureUuidFromUrl(url);
          if (uuid && (method === "DELETE" || /\/files\b/i.test(url))) {
            S.lastDeleteSignals.set(uuid, {
              ok: this.status >= 200 && this.status < 300, ts: Date.now(), url, status: this.status,
            });
          }
        } catch (e) {
          /* ignore */
        }
      });
      return origSend.apply(this, arguments);
    };
  }

  patchFetch();
  patchXHR();

  // -------------------------------------------------------
  // Row parsing
  // -------------------------------------------------------
  function getFileRows() {
    const anchors = Array.from(document.querySelectorAll('a[href^="/files?file="]'));
    const rows = [];
    for (const a of anchors) {
      const fileId = extractFileIdFromHref(a.getAttribute("href"));
      if (!fileId) continue;
      const li = a.closest("li") || a;
      rows.push({ fileId, fileName: "", a, li });
    }
    const seen = new Set();
    return rows
      .filter((r) => (seen.has(r.fileId) ? false : (seen.add(r.fileId), true)))
      .map((r) => ({ ...r, fileName: getFileName(r) }));
  }

  // -------------------------------------------------------
  // URL building — all known patterns from real Grok JSONs
  // -------------------------------------------------------
  function buildAllUrls(userId, fileId, row) {
    const base = `https://assets.grok.com/users/${userId}`;
    const text = (row.fileName || "").toLowerCase();
    const isVideo = /video|\.mp4/.test(text);

    // Universal content URL works for both uploaded and generated files
    const urls = [
      `${base}/${fileId}/content`,
    ];

    if (isVideo) {
      urls.push(
        `${base}/generated/${fileId}/generated_video.mp4`,
        `${base}/generated/${fileId}/generated_video_hd.mp4`,
      );
    }

    urls.push(
      `${base}/generated/${fileId}/image.jpg`,
      `${base}/generated/${fileId}/image.png`,
      `${base}/generated/${fileId}/generated_video.mp4`,
      `${base}/generated/${fileId}/generated_video_hd.mp4`,
    );

    // For uploaded files, the original filename may be in the URL
    const origName = (row.fileName || "").split(" ")[0];
    if (origName && /\.\w{1,10}$/.test(origName)) {
      urls.push(`${base}/${fileId}/${encodeURIComponent(origName)}`);
      urls.push(`${base}/uploaded/${fileId}/${encodeURIComponent(origName)}`);
      urls.push(`${base}/uploads/${fileId}/${encodeURIComponent(origName)}`);
    }

    // Generic uploaded patterns
    urls.push(
      `${base}/uploaded/${fileId}/content`,
      `${base}/uploads/${fileId}/content`,
    );

    // De-dup
    return [...new Set(urls)];
  }

  function extFromContentType(ct) {
    if (!ct) return null;
    const map = {
      "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
      "image/svg+xml": "svg", "image/bmp": "bmp", "image/tiff": "tiff",
      "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
      "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg",
      "application/pdf": "pdf", "application/zip": "zip",
      "application/x-tar": "tar", "application/gzip": "gz",
      "text/plain": "txt", "text/html": "html", "text/css": "css",
      "text/javascript": "js", "text/x-python": "py",
      "application/json": "json", "application/xml": "xml",
      "application/x-sh": "sh", "application/x-shellscript": "sh",
      "application/octet-stream": "bin",
    };
    const lower = ct.toLowerCase();
    for (const [mime, ext] of Object.entries(map)) {
      if (lower.includes(mime)) return ext;
    }
    return null;
  }

  function extFromUrl(url) {
    const last = url.split("/").pop().split("?")[0];
    const m = last.match(/\.(\w{2,5})$/);
    return m ? m[1] : null;
  }

  // -------------------------------------------------------
  // Download helpers
  // -------------------------------------------------------
  function gmFetchBlob(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === "undefined") {
        reject(new Error("GM_xmlhttpRequest not available"));
        return;
      }
      GM_xmlhttpRequest({
        method: "GET",
        url,
        responseType: "blob",
        timeout: CFG.downloadTimeoutMs,
        onload(res) {
          if (res.status >= 200 && res.status < 300 && res.response && res.response.size > 0) {
            resolve({ blob: res.response, status: res.status, contentType: res.responseHeaders.match(/content-type:\s*([^\r\n]+)/i)?.[1] || "" });
          } else {
            reject(new Error(`HTTP ${res.status}`));
          }
        },
        onerror(err) { reject(err); },
        ontimeout() { reject(new Error("timeout")); },
      });
    });
  }

  async function fetchBlobFallback(url) {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob || blob.size === 0) throw new Error("Empty response");
    return { blob, status: res.status, contentType: res.headers.get("content-type") || "" };
  }

  async function downloadBlob(url) {
    try {
      return await gmFetchBlob(url);
    } catch (e) {
      log("GM_xmlhttpRequest failed, trying fetch:", e.message || e);
      return await fetchBlobFallback(url);
    }
  }

  function saveBlob(blob, filename) {
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 10000);
  }

  function sanitizeFilename(name) {
    return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim() || "file";
  }

  function makeDownloadFilename(displayName, ext) {
    let name = sanitizeFilename(displayName);
    if (!ext) ext = "bin";

    // If the name already has a file extension, keep it as-is
    const existingExt = name.match(/\.(\w{1,10})$/);
    if (existingExt) return name;

    return name + "." + ext;
  }

  function markRowVisually(row, kind) {
    if (!row || !row.li) return;
    if (kind === "downloading") {
      row.li.style.opacity = "0.55";
      row.li.style.filter = "grayscale(0.6)";
    } else if (kind === "downloaded") {
      row.li.style.opacity = "0.35";
      row.li.style.outline = "1px solid rgba(90, 220, 120, 0.75)";
      row.li.style.outlineOffset = "2px";
    } else if (kind === "skipped") {
      row.li.style.opacity = "0.65";
      row.li.style.outline = "1px solid rgba(255, 180, 0, 0.7)";
      row.li.style.outlineOffset = "2px";
    } else if (kind === "failed") {
      row.li.style.opacity = "0.5";
      row.li.style.outline = "1px solid rgba(255, 60, 60, 0.7)";
      row.li.style.outlineOffset = "2px";
    }
  }

  // -------------------------------------------------------
  // Delete helpers (from Grok Batch Deleter)
  // -------------------------------------------------------
  function isElementInDOM(el) {
    return !!(el && el.ownerDocument && el.ownerDocument.contains(el));
  }

  function makeClickable(btn) {
    if (!btn) return;
    btn.classList.remove("hidden");
    btn.style.display = "inline-flex";
    btn.style.visibility = "visible";
    btn.style.opacity = "1";
    btn.style.pointerEvents = "auto";
    btn.style.width = "auto";
  }

  function firePointerEvents(el) {
    if (!el) return;
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) {
      try {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
      } catch (e) {
        el.dispatchEvent(new Event(type, { bubbles: true }));
      }
    }
  }

  function findDeleteButton(row) {
    const btn = row.li.querySelector('button[aria-label="Delete file"]')
             || row.a.querySelector('button[aria-label="Delete file"]');
    return btn || null;
  }

  function findOpenDialog() {
    const candidates = [
      ...document.querySelectorAll('[role="alertdialog"]'),
      ...document.querySelectorAll('[role="dialog"]'),
      ...document.querySelectorAll("[data-state='open'] [role='dialog']"),
      ...document.querySelectorAll("[data-state='open'][role='dialog']"),
    ];

    // Also look for any visible modal/overlay that contains "Are you sure"
    if (!candidates.length) {
      const allDivs = document.querySelectorAll("div, section, aside");
      for (const el of allDivs) {
        const txt = (el.innerText || "").slice(0, 200);
        if (/are you sure/i.test(txt)) {
          const style = window.getComputedStyle(el);
          if (style && style.display !== "none" && (style.position === "fixed" || style.position === "absolute")) {
            candidates.push(el);
          }
        }
      }
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
      const d = candidates[i];
      const style = window.getComputedStyle(d);
      if (style && style.display !== "none" && style.visibility !== "hidden" && d.offsetParent !== null) return d;
    }
    return candidates.length ? candidates[candidates.length - 1] : null;
  }

  function findConfirmButton(dialog) {
    if (!dialog) return null;
    const aria =
      dialog.querySelector('button[aria-label="Delete"]') ||
      dialog.querySelector('button[aria-label*="Delete"]') ||
      dialog.querySelector('button[aria-label*="Confirm"]');
    if (aria) return aria;

    const buttons = Array.from(dialog.querySelectorAll("button"));
    const text = (b) => (b.innerText || b.textContent || "").trim().toLowerCase();
    return buttons.find((b) => {
      const t = text(b);
      if (!t) return false;
      if (/cancel|keep|close|no/.test(t)) return false;
      return /delete|confirm|yes|ok/.test(t);
    }) || null;
  }

  // -------------------------------------------------------
  // Auto-confirm: watches for "Are you sure?" dialogs and clicks Delete
  // -------------------------------------------------------
  let _autoConfirmTimer = null;

  function autoConfirmTick() {
    try {
      const dialog = findOpenDialog();
      if (!dialog) return;

      const confirmBtn = findConfirmButton(dialog);
      if (confirmBtn) {
        log("Auto-confirm: clicking Delete in dialog");
        confirmBtn.click();
      }
    } catch (e) {
      /* ignore */
    }
  }

  function startAutoConfirm() {
    if (_autoConfirmTimer) return;
    _autoConfirmTimer = setInterval(autoConfirmTick, 400);
    log("Auto-confirm watcher started");
  }

  function stopAutoConfirm() {
    if (_autoConfirmTimer) {
      clearInterval(_autoConfirmTimer);
      _autoConfirmTimer = null;
      log("Auto-confirm watcher stopped");
    }
  }

  async function waitForDialog(timeoutMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      const d = findOpenDialog();
      if (d) return d;
      await sleep(60);
    }
    return null;
  }

  async function waitForInlineConfirmButton(row, timeoutMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      const btn =
        row.li.querySelector('button[aria-label="Delete"]') ||
        row.li.querySelector('button[aria-label*="Delete"]');
      if (btn) return btn;
      await sleep(50);
    }
    return null;
  }

  async function waitForDeleteSignal(fileId, timeoutMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      const sig = S.lastDeleteSignals.get(fileId);
      if (sig && sig.ok) return sig;
      await sleep(80);
    }
    return null;
  }

  async function waitRowGone(row, timeoutMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      if (!isElementInDOM(row.li)) return true;
      await sleep(80);
    }
    return false;
  }

  async function deleteFileRow(row) {
    const fileId = row.fileId;
    const fileName = row.fileName || fileId;

    // React may have re-rendered the list during download; re-find the row.
    const freshRows = getFileRows();
    const freshRow = freshRows.find((r) => r.fileId === fileId);
    const target = freshRow || row;

    if (!isElementInDOM(target.li)) {
      log("Row already gone from DOM for", fileId);
      S.countDeleted += 1;
      return true;
    }

    setStatus(`${now()} - Deleting ${fileName}`);

    // Scroll into view & hover to reveal hidden action buttons.
    target.li.scrollIntoView({ block: "center", inline: "nearest" });
    firePointerEvents(target.li);
    firePointerEvents(target.a);
    await sleep(250);

    for (let attempt = 1; attempt <= CFG.maxDeleteRetries; attempt++) {
      if (!S.running || S.stopRequested) return false;

      setStatus(`${now()} - Deleting ${fileName} (attempt ${attempt}/${CFG.maxDeleteRetries})`);

      // 1) Click trash button
      const delBtn = findDeleteButton(target);
      if (!delBtn) {
        setStatus(`${now()} - No delete button for ${fileName} (attempt ${attempt})`);
        firePointerEvents(target.li);
        await sleep(300);
        continue;
      }

      makeClickable(delBtn);
      await sleep(30);
      delBtn.click();
      await sleep(CFG.deleteStepDelayMs);

      // 2) Confirm: inline check button first, dialog fallback
      const inlineConfirm = await waitForInlineConfirmButton(target, 2000);
      if (inlineConfirm) {
        makeClickable(inlineConfirm);
        await sleep(30);
        inlineConfirm.click();
        await sleep(CFG.deleteStepDelayMs);
      } else {
        const dialog = await waitForDialog(CFG.dialogWaitMs);
        if (!dialog) {
          setStatus(`${now()} - No confirm UI for ${fileName} (attempt ${attempt}), retrying`);
          await sleep(CFG.deleteStepDelayMs);
          continue;
        }

        const confirmBtn = findConfirmButton(dialog);
        if (!confirmBtn) {
          setStatus(`${now()} - No confirm button for ${fileName} (attempt ${attempt}), retrying`);
          await sleep(CFG.deleteStepDelayMs);
          continue;
        }

        confirmBtn.click();
        await sleep(CFG.deleteStepDelayMs);
      }

      // 3) Wait for delete to land (network signal OR row disappears)
      const sig = await waitForDeleteSignal(fileId, CFG.deleteWaitMs);
      if (sig && sig.ok) {
        const gone = await waitRowGone(target, 1200);
        if (!gone && isElementInDOM(target.li)) target.li.remove();
        S.countDeleted += 1;
        setStatus(`${now()} - Deleted OK: ${fileName} (status ${sig.status})`);
        return true;
      }

      const gone = await waitRowGone(target, 1800);
      if (gone) {
        S.countDeleted += 1;
        setStatus(`${now()} - Deleted (row gone): ${fileName}`);
        return true;
      }

      setStatus(`${now()} - Delete uncertain for ${fileName} (attempt ${attempt}), retrying`);
      await sleep(CFG.deleteStepDelayMs);
    }

    setStatus(`${now()} - Delete failed after ${CFG.maxDeleteRetries} attempts for ${fileName}`);
    return false;
  }

  // -------------------------------------------------------
  // Core download logic
  // -------------------------------------------------------
  async function downloadOne(row, fileNum) {
    if (!row || !row.fileId) return false;

    const fileId = row.fileId;
    const fileName = row.fileName || fileId;

    if (S.processed.has(fileId)) return false;
    S.processed.add(fileId);
    S.currentFileNum = fileNum;
    S.countTried += 1;

    if (fileNum < S.startFrom) {
      setStatus(`${now()} - #${fileNum} skip (start from #${S.startFrom})`);
      S.countSkipped += 1;
      return true;
    }

    setStatus(`${now()} - #${fileNum}/${S.totalSeen} ${fileName}`);
    markRowVisually(row, "downloading");

    if (S.dryRun) {
      await sleep(120);
      markRowVisually(row, "skipped");
      S.countSkipped += 1;
      return true;
    }

    if (!S.running || S.stopRequested) return false;

    // 1) Collect all candidate URLs (cached mediaUrl first, then constructed)
    const urls = [];

    const meta = S.fileMetadata.get(fileId);
    if (meta && meta.mediaUrl) urls.push(meta.mediaUrl);

    if (!S.userId) {
      S.userId = detectUserIdFromPage();
      if (S.userId) {
        log("Detected userId from page:", S.userId);
        updateUserIdDisplay();
      }
    }

    if (S.userId) {
      for (const u of buildAllUrls(S.userId, fileId, row)) {
        if (!urls.includes(u)) urls.push(u);
      }
    }

    if (!urls.length) {
      setStatus(`${now()} - No userId & no cached URL for ${fileName}, skipping`);
      markRowVisually(row, "skipped");
      S.countSkipped += 1;
      return true;
    }

    // 2) Try each URL until one succeeds
    for (const url of urls) {
      if (!S.running || S.stopRequested) return false;

      const shortUrl = url.split("/").slice(-2).join("/");
      setStatus(`${now()} - Trying ${shortUrl} for ${fileName}`);
      try {
        const { blob, contentType } = await downloadBlob(url);
        const ext = extFromUrl(url) || extFromContentType(contentType || "") || "bin";
        saveBlob(blob, makeDownloadFilename(fileName, ext));
        S.countDownloaded += 1;
        markRowVisually(row, "downloaded");
        setStatus(`${now()} - Downloaded OK: ${fileName} (${ext}, ${(blob.size / 1024).toFixed(0)} KB)`);

        if (S.deleteAfterDL) {
          await sleep(300);
          await deleteFileRow(row);
        }

        await sleep(CFG.stepDelayMs);
        return true;
      } catch (e) {
        log(`URL failed for ${fileId}:`, shortUrl, e.message || e);
      }
    }

    markRowVisually(row, "failed");
    S.countFailed += 1;
    setStatus(`${now()} - All ${urls.length} URLs failed for ${fileName}`);
    return true;
  }

  async function scrollToLoadMore() {
    const before = document.body.scrollHeight;
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(700);
    return document.body.scrollHeight > before;
  }

  async function mainLoop() {
    let idlePasses = 0;
    let globalIndex = 0;

    while (S.running && !S.stopRequested) {
      const allRows = getFileRows();
      const rows = allRows.filter((r) => !S.processed.has(r.fileId));
      S.totalSeen = allRows.length + S.processed.size;

      if (!rows.length) {
        const grew = await scrollToLoadMore();
        idlePasses += 1;
        setStatus(`${now()} - No new rows (idle ${idlePasses}/${CFG.scrollIdlePassesToStop}), total seen: ${S.totalSeen}`);
        if (!grew && idlePasses >= CFG.scrollIdlePassesToStop) break;
        await sleep(350);
        continue;
      }

      idlePasses = 0;
      for (const r of rows) {
        if (!S.running || S.stopRequested) break;
        globalIndex = S.processed.size + 1;
        await downloadOne(r, globalIndex);
        updateCounters();
      }
    }

    S.running = false;
    S.stopRequested = false;
    stopAutoConfirm();
    updateButtons();
    setStatus(
      `${now()} - Stopped at #${S.currentFileNum}. ok=${S.countDownloaded} del=${S.countDeleted} skip=${S.countSkipped} fail=${S.countFailed}`
    );
  }

  // -------------------------------------------------------
  // UI
  // -------------------------------------------------------
  function updateCounters() {
    const el = document.getElementById("gbdl_counts");
    if (!el) return;
    el.textContent = `#${S.currentFileNum}/${S.totalSeen} | ok: ${S.countDownloaded} | del: ${S.countDeleted} | skip: ${S.countSkipped} | fail: ${S.countFailed}`;
  }

  function updateButtons() {
    const start = document.getElementById("gbdl_start");
    const stop = document.getElementById("gbdl_stop");
    if (start) start.disabled = S.running;
    if (stop) stop.disabled = !S.running;
  }

  function updateUserIdDisplay() {
    const el = document.getElementById("gbdl_uid");
    if (el) el.textContent = S.userId ? S.userId.slice(0, 8) + "…" : "(detecting…)";
  }

  function injectUI() {
    if (document.getElementById("gbdl_panel")) return;

    GM_addStyle(`
      #gbdl_panel {
        position: fixed;
        top: 190px;
        right: 12px;
        z-index: 999999;
        width: 320px;
        background: rgba(15,15,18,0.92);
        color: #fff;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 12px;
        padding: 10px 10px 8px 10px;
        font: 12px/1.25 system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, Arial, sans-serif;
        box-shadow: 0 10px 30px rgba(0,0,0,0.35);
      }
      #gbdl_panel button {
        cursor: pointer;
        border-radius: 10px;
        border: 1px solid rgba(255,255,255,0.14);
        background: rgba(255,255,255,0.08);
        color: #fff;
        padding: 6px 10px;
        font-weight: 600;
      }
      #gbdl_panel button:disabled { opacity: 0.5; cursor: not-allowed; }
      #gbdl_panel .row { display:flex; gap:8px; align-items:center; margin-top:8px; }
      #gbdl_panel .muted { color: rgba(255,255,255,0.72); font-weight: 500; }
      #gbdl_panel input[type="checkbox"] { transform: translateY(1px); }
      #gbdl_panel .status {
        margin-top: 8px;
        padding: 6px 8px;
        background: rgba(0,0,0,0.25);
        border-radius: 10px;
        border: 1px solid rgba(255,255,255,0.10);
        max-height: 72px;
        overflow: auto;
        white-space: pre-wrap;
      }
      #gbdl_panel .title { font-size: 13px; font-weight: 800; letter-spacing: 0.2px; }
      #gbdl_panel .warn { color: #ffcc66; font-weight: 700; }
      #gbdl_panel .uid-row { font-size: 11px; margin-top: 4px; }
    `);

    const div = document.createElement("div");
    div.id = "gbdl_panel";
    div.innerHTML = `
      <div class="title">Grok Files bulk download</div>
      <div class="muted">Downloads via direct media URL</div>
      <div class="uid-row muted">userId: <span id="gbdl_uid">(detecting…)</span></div>

      <div class="row">
        <button id="gbdl_start">Start</button>
        <button id="gbdl_stop" disabled>Stop</button>
        <label class="muted" style="margin-left:auto;">
          <input id="gbdl_dryrun" type="checkbox" checked />
          Dry run
        </label>
      </div>
      <div class="row">
        <label class="muted">
          <input id="gbdl_delafdl" type="checkbox" />
          Delete after DL
        </label>
        <label class="muted" style="margin-left:auto; display:flex; align-items:center; gap:4px;">
          Start from #
          <input id="gbdl_startfrom" type="number" min="1" value="1"
            style="width:60px; background:rgba(255,255,255,0.1); color:#fff; border:1px solid rgba(255,255,255,0.2); border-radius:6px; padding:3px 6px; font-size:12px;" />
        </label>
      </div>

      <div class="row muted">
        <span class="warn">Tip:</span>
        <span>Allow multiple downloads if the browser asks.</span>
      </div>

      <div id="gbdl_counts" class="muted" style="margin-top:8px;">#0/0 | ok: 0 | del: 0 | skip: 0 | fail: 0</div>
      <div id="gbdl_status" class="status">Idle</div>
    `;

    document.documentElement.appendChild(div);

    document.getElementById("gbdl_dryrun").addEventListener("change", (e) => {
      S.dryRun = !!e.target.checked;
      updateCounters();
    });

    document.getElementById("gbdl_delafdl").addEventListener("change", (e) => {
      S.deleteAfterDL = !!e.target.checked;
    });

    document.getElementById("gbdl_startfrom").addEventListener("change", (e) => {
      S.startFrom = Math.max(1, parseInt(e.target.value, 10) || 1);
    });

    document.getElementById("gbdl_start").addEventListener("click", async () => {
      if (S.running) return;
      if (!location.pathname.startsWith("/files")) {
        setStatus(`${now()} - Not on /files, refusing to run`);
        return;
      }

      if (!S.userId) {
        S.userId = detectUserIdFromPage();
        updateUserIdDisplay();
      }

      if (!S.userId && !S.dryRun) {
        setStatus(`${now()} - Cannot detect userId. Scroll the page or reload so thumbnails load, then try again.`);
        return;
      }

      S.startFrom = Math.max(1, parseInt(document.getElementById("gbdl_startfrom").value, 10) || 1);
      S.running = true;
      S.stopRequested = false;
      if (S.deleteAfterDL) startAutoConfirm();
      updateButtons();
      updateCounters();
      setStatus(`${now()} - Started from #${S.startFrom} (userId=${S.userId || "none"})`);

      await sleep(100);
      mainLoop().catch((e) => {
        S.running = false;
        S.stopRequested = false;
        stopAutoConfirm();
        updateButtons();
        setStatus(`${now()} - ERROR: ${String(e && e.message ? e.message : e)}`);
        console.error(e);
      });
    });

    document.getElementById("gbdl_stop").addEventListener("click", () => {
      if (!S.running) return;
      S.stopRequested = true;
      stopAutoConfirm();
      setStatus(`${now()} - Stop requested`);
      updateButtons();
    });

    updateButtons();
    updateCounters();

    setTimeout(() => {
      if (!S.userId) {
        S.userId = detectUserIdFromPage();
        updateUserIdDisplay();
      }
    }, 3000);
  }

  function onReady(fn) {
    if (document.readyState === "complete" || document.readyState === "interactive") fn();
    else document.addEventListener("DOMContentLoaded", fn, { once: true });
  }

  onReady(() => {
    injectUI();
    log("Loaded. Open https://grok.com/files then click Start.");
  });
})();
