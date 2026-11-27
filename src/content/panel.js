(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});
  const state = YTDL.state;
  const { ICON_DOWNLOAD, ICON_CLOSE, ICON_CHECK, ICON_ALERT, ICON_CLOUD_OFF, ICON_CROSSHAIR } = {
    ICON_DOWNLOAD: YTDL.icons.DOWNLOAD,
    ICON_CLOSE: YTDL.icons.CLOSE,
    ICON_CHECK: YTDL.icons.CHECK,
    ICON_ALERT: YTDL.icons.ALERT,
    ICON_CLOUD_OFF: YTDL.icons.CLOUD_OFF,
    ICON_CROSSHAIR: YTDL.icons.CROSSHAIR
  };

  const subtitleUrlMap = new Map();

  function cacheSubtitleUrls(formatsData) {
    subtitleUrlMap.clear();
    if (!formatsData) return;
    for (const list of [formatsData.subtitles, formatsData.automatic_captions]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && item.code && item.baseUrl) {
          subtitleUrlMap.set(item.code, item.baseUrl);
        }
      }
    }
  }

  function formatSrtTime(ms) {
    const total = Math.max(0, Math.floor(ms));
    const h = Math.floor(total / 3600000);
    const m = Math.floor((total % 3600000) / 60000);
    const s = Math.floor((total % 60000) / 1000);
    const rem = total % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(rem).padStart(3, "0")}`;
  }

  function json3ToSrt(data) {
    if (!data || !Array.isArray(data.events)) return "";
    const blocks = [];
    let index = 1;
    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs) || !Number.isFinite(ev.tStartMs)) continue;
      const text = ev.segs
        .map((s) => (s && s.utf8) || "")
        .join("")
        .replace(/\r?\n/g, " ")
        .trim();
      if (!text) continue;
      const start = ev.tStartMs;
      const end = start + (Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0 ? ev.dDurationMs : 2000);
      blocks.push(`${index}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`);
      index += 1;
    }
    return blocks.length ? `${blocks.join("\n\n")}\n` : "";
  }

  async function tryFetchSrtInBrowser(baseUrl) {
    if (!baseUrl || !/^https:\/\/[^/]*youtube\.com\//i.test(baseUrl)) return "";
    const sep = baseUrl.includes("?") ? "&" : "?";
    const res = await fetch(`${baseUrl}${sep}fmt=json3`, { credentials: "include" });
    if (!res.ok) return "";
    const json = await res.json();
    return json3ToSrt(json);
  }

  function errorText(code) {
    if (code === "timeout") return "Native host timed out";
    if (code === "offline") return "Native host is unavailable";
    return String(code || "Something went wrong");
  }

  function isSetupError(code, message) {
    return (
      code === "host_not_installed" ||
      code === "host_forbidden" ||
      /not registered|install-host\.ps1|allowed_origins/i.test(String(message || ""))
    );
  }

  function isContextInvalidated(message) {
    return /Extension context invalidated/i.test(String(message || ""));
  }

  function showToast(message, isError) {
    const shortsMode = YTDL.isShortsPage();
    const host = shortsMode ? document.body : document.querySelector("#movie_player");
    if (!host) return;
    document.querySelectorAll(".ytdl-toast").forEach((node) => node.remove());
    const toast = document.createElement("div");
    toast.className = `ytdl-toast${isError ? " ytdl-toast-error" : ""}${shortsMode ? " ytdl-toast-fixed" : ""}`;
    toast.innerHTML = `${isError ? ICON_ALERT : ICON_CHECK}<span></span>`;
    toast.querySelector("span").textContent = message;
    host.appendChild(toast);
    setTimeout(() => toast.remove(), 3800);
  }

  function updatePanelPosition() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;

    if (YTDL.isShortsPage()) {
      panel.classList.add("ytdl-panel-shorts");
      const actionsBar = YTDL.getShortsActionsBar();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 720;

      if (actionsBar) {
        const rect = actionsBar.getBoundingClientRect();
        const availableLeft = rect.left - 24;
        if (availableLeft >= 280) {
          const panelWidth = Math.min(392, Math.floor(availableLeft));
          const rightOffset = Math.max(12, Math.round(vw - rect.left + 12));
          const bottomOffset = Math.max(12, Math.min(vh - 200, Math.round(vh - rect.bottom)));
          panel.style.width = `${panelWidth}px`;
          panel.style.right = `${rightOffset}px`;
          panel.style.left = "";
          panel.style.bottom = `${bottomOffset}px`;
          panel.style.maxHeight = `${Math.max(200, Math.round(vh - bottomOffset - 12))}px`;
          return;
        }
      }

      const fallbackWidth = Math.min(392, Math.max(260, vw - 24));
      panel.style.width = `${fallbackWidth}px`;
      panel.style.right = "12px";
      panel.style.left = "";
      panel.style.bottom = "12px";
      panel.style.maxHeight = `${Math.max(200, Math.round(vh - 24))}px`;
      return;
    }

    panel.classList.remove("ytdl-panel-shorts");
    panel.style.width = "";
    panel.style.left = "";
    panel.style.right = "";

    const player = document.querySelector("#movie_player");
    if (!player) return;
    const chromeBottom = player.querySelector(".ytp-chrome-bottom");
    const playerRect = player.getBoundingClientRect();
    if (playerRect.height <= 0) return;

    let bottomClearance = player.classList.contains("ytp-big-mode") ? 86 : 78;
    if (chromeBottom) {
      const barRect = chromeBottom.getBoundingClientRect();
      const barHeight = Math.max(
        chromeBottom.offsetHeight || 0,
        barRect.height > 0 ? playerRect.bottom - barRect.top : 0
      );
      if (barHeight > 0) {
        bottomClearance = Math.max(70, Math.round(barHeight + 24));
      }
    }
    panel.style.bottom = `${bottomClearance}px`;
    const maxAllowedHeight = Math.max(180, Math.round(playerRect.height - bottomClearance - 12));
    panel.style.maxHeight = `min(72vh, ${maxAllowedHeight}px)`;
  }

  function updateBodyScrollFade() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const body = panel.querySelector(".ytdl-body");
    if (!body) return;
    const canScroll = body.scrollHeight > body.clientHeight + 2;
    const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
    body.classList.toggle("ytdl-scroll-fade", canScroll && !atBottom);
  }

  function ensurePanel() {
    const shortsMode = YTDL.isShortsPage();
    const mountHost = shortsMode ? document.body : document.querySelector("#movie_player");
    if (!mountHost) return null;
    let panel = document.querySelector(".ytdl-panel");
    if (panel) {
      if (panel.parentElement !== mountHost) {
        mountHost.appendChild(panel);
      }
      return panel;
    }

    panel = document.createElement("div");
    panel.className = `ytdl-panel${shortsMode ? " ytdl-panel-shorts" : ""}`;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Download options");
    panel.hidden = true;
    panel.innerHTML = `
      <div class="ytdl-head">
        <div class="ytdl-head-text">
          <h2 class="ytdl-head-title">Download</h2>
          <p class="ytdl-head-sub"></p>
        </div>
        <button class="ytdl-close" type="button" aria-label="Close">${ICON_CLOSE}</button>
      </div>
      <div class="ytdl-nav-row">
        <div class="ytdl-tabs" role="tablist" aria-label="Download type">
          <span class="ytdl-pill-indicator" aria-hidden="true"></span>
          <button class="ytdl-tab" type="button" role="tab" data-tab="video">Video</button>
          <button class="ytdl-tab" type="button" role="tab" data-tab="audio">Audio</button>
          <button class="ytdl-tab" type="button" role="tab" data-tab="assets">Assets</button>
        </div>
        <div class="ytdl-codec-switch" role="radiogroup" aria-label="Codec preference" hidden>
          <span class="ytdl-pill-indicator ytdl-pill-indicator-sub" aria-hidden="true"></span>
          <button class="ytdl-codec-opt" type="button" role="radio" data-codec="best" title="Best quality available (VP9 / AV1 / H.264)">Best</button>
          <button class="ytdl-codec-opt" type="button" role="radio" data-codec="h264" title="Prefer H.264 MP4 for video editors like Premiere Pro (auto-transcodes VP9/AV1 or >1080p)">H.264 (Edit)</button>
        </div>
      </div>
      <div class="ytdl-clip" hidden>
        <div class="ytdl-clip-bar">
          <label class="ytdl-clip-toggle">
            <input class="ytdl-clip-enable" type="checkbox">
            <span class="ytdl-clip-switch" aria-hidden="true"><span class="ytdl-clip-thumb"></span></span>
            <span class="ytdl-clip-title">Clip / Trim</span>
          </label>
          <span class="ytdl-clip-badge" hidden></span>
        </div>
        <div class="ytdl-clip-controls" aria-hidden="true" hidden>
          <div class="ytdl-clip-controls-inner">
            <div class="ytdl-clip-row">
              <div class="ytdl-clip-field">
                <span class="ytdl-clip-label">Start</span>
                <div class="ytdl-clip-input-wrap">
                  <input class="ytdl-clip-input" data-field="start" type="text" spellcheck="false" autocomplete="off" placeholder="00:00" aria-label="Clip start time" tabindex="-1">
                  <button class="ytdl-clip-now" data-field="start" type="button" title="Set to current playback time" aria-label="Set start to current playback time" tabindex="-1">${ICON_CROSSHAIR}</button>
                </div>
              </div>
              <div class="ytdl-clip-field">
                <span class="ytdl-clip-label">End</span>
                <div class="ytdl-clip-input-wrap">
                  <input class="ytdl-clip-input" data-field="end" type="text" spellcheck="false" autocomplete="off" placeholder="End" aria-label="Clip end time" tabindex="-1">
                  <button class="ytdl-clip-now" data-field="end" type="button" title="Set to current playback time" aria-label="Set end to current playback time" tabindex="-1">${ICON_CROSSHAIR}</button>
                </div>
              </div>
            </div>
            <label class="ytdl-clip-exact">
              <input class="ytdl-clip-exact-cb" type="checkbox" checked tabindex="-1">
              <span class="ytdl-clip-checkbox" aria-hidden="true">${ICON_CHECK}</span>
              <span>Exact cuts (re-encode)</span>
            </label>
            <p class="ytdl-clip-error" role="alert" hidden></p>
          </div>
        </div>
      </div>
      <div class="ytdl-banner" role="status" hidden></div>
      <div class="ytdl-body"></div>
      <div class="ytdl-foot" hidden>
        <div class="ytdl-foot-inner">
          <div class="ytdl-progress-main">
            <div class="ytdl-progress-head">
              <span class="ytdl-progress-label" aria-live="polite"></span>
              <span class="ytdl-progress-pct"></span>
            </div>
            <div class="ytdl-progress-track"><div class="ytdl-progress-fill"></div></div>
          </div>
          <button class="ytdl-open-folder" type="button" hidden>Open folder</button>
          <button class="ytdl-cancel" type="button" hidden>Cancel</button>
        </div>
      </div>
    `;

    ["click", "dblclick", "mousedown", "pointerdown", "contextmenu", "keydown", "keypress", "keyup"].forEach((name) => {
      panel.addEventListener(name, (event) => event.stopPropagation());
    });

    panel.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      YTDL.pressDown(YTDL.getPressTarget(event.target));
    });
    panel.addEventListener("pointerup", (event) => {
      YTDL.releasePressedElement(YTDL.getPressTarget(event.target));
    });
    panel.addEventListener("pointerout", (event) => {
      const target = YTDL.getPressTarget(event.target);
      if (target && (!event.relatedTarget || !target.contains(event.relatedTarget))) {
        YTDL.releasePressedElement(target);
      }
    });

    panel.querySelector(".ytdl-close").addEventListener("click", closePanel);

    panel.querySelectorAll(".ytdl-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        if (state.activeTab === tab.dataset.tab) return;
        state.activeTab = tab.dataset.tab;
        state.showAllFormats = false;
        state.animateTabSlide = true;
        state.animateTabBody = true;
        state.staggerNextRows = false;
        render();
      });
    });

    panel.querySelectorAll(".ytdl-codec-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextPremiere = btn.dataset.codec === "h264";
        if (nextPremiere === state.premiereReady) return;
        YTDL.savePremiereSetting(nextPremiere);
        state.animateCodecSlide = true;
        render();
      });
    });

    const clipEnable = panel.querySelector(".ytdl-clip-enable");
    clipEnable.addEventListener("change", () => {
      state.clip.enabled = clipEnable.checked;
      syncClipUI();
    });

    panel.querySelectorAll(".ytdl-clip-input").forEach((input) => {
      input.addEventListener("input", () => {
        state.clip[input.dataset.field] = input.value;
        syncClipUI();
      });
    });

    panel.querySelectorAll(".ytdl-clip-now").forEach((btn) => {
      btn.addEventListener("click", () => {
        const video = YTDL.getActiveVideoElement();
        if (!video || !Number.isFinite(video.currentTime)) return;
        const field = btn.dataset.field;
        const formatted = YTDL.formatInputTimestamp(video.currentTime, YTDL.getVideoDuration());
        state.clip[field] = formatted;
        const input = panel.querySelector(`.ytdl-clip-input[data-field="${field}"]`);
        if (input) input.value = formatted;
        syncClipUI();
      });
    });

    const exactCb = panel.querySelector(".ytdl-clip-exact-cb");
    exactCb.addEventListener("change", () => {
      state.clip.exactCuts = exactCb.checked;
      syncClipUI();
    });

    const body = panel.querySelector(".ytdl-body");
    body.addEventListener("scroll", updateBodyScrollFade, { passive: true });

    panel.querySelector(".ytdl-cancel").addEventListener("click", cancelJob);
    panel.querySelector(".ytdl-open-folder").addEventListener("click", () => {
      const filePath = state.job && state.job.filePath ? state.job.filePath : "";
      const downloadId = state.job && typeof state.job.downloadId === "number" ? state.job.downloadId : null;
      YTDL.send({ type: "YTDL_OPEN_FOLDER", filePath, downloadId });
    });

    mountHost.appendChild(panel);
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => {
        if (state.open) {
          updatePanelPosition();
          updateBodyScrollFade();
        }
      });
      ro.observe(mountHost);
      panel._resizeObserver = ro;
    }
    state.panel = panel;
    return panel;
  }

  async function togglePanel() {
    const activeId = YTDL.currentVideoId();
    if (state.open && activeId && state.videoId === activeId) {
      closePanel();
      return;
    }
    if (activeId && state.videoId && state.videoId !== activeId && typeof YTDL.onNavigate === "function") {
      YTDL.onNavigate();
    }
    const panel = ensurePanel();
    if (!panel) return;
    YTDL.stopAnim("panel");
    state.open = true;
    panel.hidden = false;
    updatePanelPosition();

    YTDL.animatePanelOpen(panel);

    await YTDL.loadPremiereSetting();
    if (!state.open) return;
    if (!state.formats || state.videoId !== YTDL.currentVideoId()) {
      loadFormats();
    } else {
      state.staggerNextRows = true;
      render();
    }
  }

  function closePanel() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!state.open && (!panel || panel.hidden)) return;
    state.open = false;
    if (!panel) return;
    YTDL.stopAnim("panel-height");
    panel.style.height = "";
    delete panel.dataset.hasRendered;
    YTDL.animatePanelClose(panel, () => !state.open);
  }

  async function loadFormats() {
    const videoId = YTDL.currentVideoId();
    const token = ++state.loadToken;
    state.videoId = videoId;

    await YTDL.loadPremiereSetting();
    if (token !== state.loadToken || state.videoId !== videoId) return;

    const cached = YTDL.cachedFormats(videoId);
    if (cached) {
      state.loading = false;
      state.error = null;
      state.errorCode = null;
      state.formats = cached;
      const hasVideo = cached.formats.some((format) => format.kind !== "audio");
      state.activeTab = hasVideo ? "video" : "audio";
      state.showAllFormats = false;
      state.staggerNextRows = true;
      YTDL.updateButtonBusy();
      render();
      return;
    }

    state.loading = true;
    state.error = null;
    state.errorCode = null;
    state.formats = null;
    state.showAllFormats = false;

    const preview =
      typeof YTDL.fetchPageFormats === "function" ? await YTDL.fetchPageFormats(videoId) : null;
    if (token !== state.loadToken || state.videoId !== videoId) return;

    if (preview && Array.isArray(preview.formats) && preview.formats.length) {
      cacheSubtitleUrls(preview);
      state.loading = false;
      state.formats = preview;
      const hasVideo = preview.formats.some((format) => format.kind !== "audio");
      state.activeTab = hasVideo ? "video" : "audio";
      state.staggerNextRows = true;
      YTDL.updateButtonBusy();
      render();
    } else {
      YTDL.updateButtonBusy();
      render();
    }

    const response = await YTDL.fetchFormats(videoId);

    if (token !== state.loadToken || state.videoId !== videoId) return;

    state.loading = false;
    YTDL.updateButtonBusy();
    if (response.ok && response.data && Array.isArray(response.data.formats)) {
      const hadPreview = Boolean(state.formats && state.formats._isPreview);
      if (hadPreview) {
        for (const list of [response.data.subtitles, response.data.automatic_captions]) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (item && item.code && !item.baseUrl && subtitleUrlMap.has(item.code)) {
              item.baseUrl = subtitleUrlMap.get(item.code);
            }
          }
        }
      }
      state.formats = response.data;
      if (!hadPreview) {
        const hasVideo = response.data.formats.some((format) => format.kind !== "audio");
        state.activeTab = hasVideo ? "video" : "audio";
        state.showAllFormats = false;
        state.staggerNextRows = true;
      } else {
        state.staggerNextRows = false;
        state.animateTabBody = false;
      }
      render();
    } else if (!state.formats) {
      state.error = errorText(response.error);
      state.errorCode = response.code || null;
      render();
    }
  }

  function buildMessageState(title, text) {
    const wrap = document.createElement("div");
    wrap.className = "ytdl-empty";
    wrap.innerHTML = `
      <span class="ytdl-empty-icon">${ICON_DOWNLOAD}</span>
      <span class="ytdl-empty-title"></span>
      <p class="ytdl-empty-text"></p>
    `;
    wrap.querySelector(".ytdl-empty-title").textContent = title;
    wrap.querySelector(".ytdl-empty-text").textContent = text;
    return wrap;
  }

  function buildErrorState() {
    const contextInvalidated = isContextInvalidated(state.error);
    const setupIssue = !contextInvalidated && isSetupError(state.errorCode, state.error);
    const hostLost =
      !contextInvalidated && (state.errorCode === "host_exited" || state.errorCode === "timeout");
    const extId =
      (!contextInvalidated && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) ||
      "<EXTENSION_ID>";

    const wrap = document.createElement("div");
    wrap.className = "ytdl-empty";
    wrap.innerHTML = `
      <span class="ytdl-empty-icon">${setupIssue || hostLost ? ICON_CLOUD_OFF : ICON_ALERT}</span>
      <span class="ytdl-empty-title"></span>
      <p class="ytdl-empty-text"></p>
      ${setupIssue ? '<code class="ytdl-empty-code"></code>' : ""}
      <div class="ytdl-empty-actions">
        <button class="ytdl-btn" type="button" data-action="${contextInvalidated ? "reload" : "retry"}">${contextInvalidated ? "Reload page" : "Retry"}</button>
        ${setupIssue ? '<button class="ytdl-btn ytdl-btn-ghost" type="button" data-action="setup">Setup guide</button>' : ""}
      </div>
    `;
    wrap.querySelector(".ytdl-empty-title").textContent = contextInvalidated
      ? "Extension was reloaded"
      : setupIssue
        ? "Native host not registered"
        : hostLost
          ? "Native host disconnected"
          : "Couldn't load formats";
    wrap.querySelector(".ytdl-empty-text").textContent = contextInvalidated
      ? "Refresh this YouTube tab to reconnect to the updated extension."
      : setupIssue
        ? "Register the local companion once in PowerShell with your Extension ID, then click Retry."
        : state.error;
    const codeEl = wrap.querySelector(".ytdl-empty-code");
    if (codeEl) {
      codeEl.textContent = `.\\host\\install-host.ps1 ${extId}`;
    }
    const primaryAction = wrap.querySelector('[data-action="reload"], [data-action="retry"]');
    if (primaryAction) {
      primaryAction.addEventListener("click", () => {
        if (contextInvalidated) location.reload();
        else loadFormats();
      });
    }
    const guide = wrap.querySelector('[data-action="setup"]');
    if (guide) {
      guide.addEventListener("click", () => YTDL.send({ type: "YTDL_OPEN_SETUP" }));
    }
    return wrap;
  }

  function buildRow(format) {
    const isAudio = format.kind === "audio";
    const row = document.createElement("button");
    row.type = "button";
    row.className = "ytdl-row";
    row.dataset.formatId = format.id;

    const baseTitle = format.formatNote || format.quality || "";
    row.dataset.baseTitle = baseTitle;
    row.title = baseTitle;

    const main = document.createElement("span");
    main.className = "ytdl-row-main";

    const head = document.createElement("span");
    head.className = "ytdl-row-head";

    const resLabel = document.createElement("span");
    resLabel.className = "ytdl-row-res";
    resLabel.textContent = isAudio ? YTDL.audioLabel(format) : YTDL.resolutionTier(format).label;
    head.appendChild(resLabel);

    if (!isAudio) {
      if (format.fps && Number(format.fps) > 30) {
        const fpsTag = document.createElement("span");
        fpsTag.className = "ytdl-row-tag";
        fpsTag.textContent = `${Math.round(format.fps)}fps`;
        head.appendChild(fpsTag);
      }
      if (format.dynamicRange && /HDR|HLG|PQ/i.test(format.dynamicRange)) {
        const hdrTag = document.createElement("span");
        hdrTag.className = "ytdl-row-tag";
        hdrTag.textContent = "HDR";
        head.appendChild(hdrTag);
      }
    }

    const sub = document.createElement("span");
    sub.className = "ytdl-row-sub";
    sub.textContent = YTDL.formatRowSubtext(format, YTDL.validateClipState());

    main.appendChild(head);
    main.appendChild(sub);

    const dlBtn = document.createElement("span");
    dlBtn.className = "ytdl-row-dl";
    dlBtn.setAttribute("aria-hidden", "true");
    dlBtn.innerHTML = ICON_DOWNLOAD;

    row.appendChild(main);
    row.appendChild(dlBtn);
    row.addEventListener("click", () => startDownload(format));
    return row;
  }

  function renderAssetsTab(body) {
    const listEl = document.createElement("div");
    listEl.className = "ytdl-list";

    const thumbRow = document.createElement("button");
    thumbRow.type = "button";
    thumbRow.className = "ytdl-row ytdl-row-thumb";

    const rawThumb =
      state.formats && typeof state.formats.thumbnail === "string" ? state.formats.thumbnail : "";
    const fallbackThumb = state.videoId
      ? `https://i.ytimg.com/vi/${encodeURIComponent(state.videoId)}/hqdefault.jpg`
      : "";
    const thumbUrl = /^https?:\/\//i.test(rawThumb) ? rawThumb : fallbackThumb;

    if (thumbUrl) {
      const thumbWrap = document.createElement("span");
      thumbWrap.className = "ytdl-thumb-wrap";
      thumbWrap.setAttribute("aria-hidden", "true");
      const thumbImg = document.createElement("img");
      thumbImg.className = "ytdl-thumb-preview";
      thumbImg.alt = "";
      thumbImg.loading = "lazy";
      thumbImg.src = thumbUrl;
      thumbImg.addEventListener("error", () => {
        if (thumbImg.dataset.fallbackUsed !== "1" && fallbackThumb && thumbImg.src !== fallbackThumb) {
          thumbImg.dataset.fallbackUsed = "1";
          thumbImg.src = fallbackThumb;
        } else {
          thumbImg.hidden = true;
        }
      });
      thumbWrap.appendChild(thumbImg);
      thumbRow.appendChild(thumbWrap);
    }

    const thumbMain = document.createElement("span");
    thumbMain.className = "ytdl-row-main";
    thumbMain.innerHTML = `
      <span class="ytdl-row-head"><span class="ytdl-row-res">Thumbnail (Max Res)</span></span>
      <span class="ytdl-row-sub">JPG · Highest available</span>
    `;
    const thumbDl = document.createElement("span");
    thumbDl.className = "ytdl-row-dl";
    thumbDl.setAttribute("aria-hidden", "true");
    thumbDl.innerHTML = ICON_DOWNLOAD;

    thumbRow.appendChild(thumbMain);
    thumbRow.appendChild(thumbDl);
    thumbRow.addEventListener("click", () => startAssetDownload({ assetType: "thumbnail" }));
    listEl.appendChild(thumbRow);

    const subOptions = YTDL.buildSubtitleOptions(state.formats);
    const selectedOpt =
      subOptions.find((o) => o.key === state.selectedSubKey) ||
      YTDL.pickDefaultSubtitleOption(subOptions);
    if (selectedOpt) state.selectedSubKey = selectedOpt.key;

    const subRow = document.createElement("div");
    subRow.className = `ytdl-row ytdl-row-asset${subOptions.length ? "" : " ytdl-row-disabled"}`;

    const subMain = document.createElement("div");
    subMain.className = "ytdl-row-main";
    subMain.innerHTML = `
      <span class="ytdl-row-head"><span class="ytdl-row-res">Subtitles (.srt)</span></span>
      <span class="ytdl-row-sub">${subOptions.length ? "SRT · Manual & auto captions" : "No captions available"}</span>
    `;

    const subControls = document.createElement("div");
    subControls.className = "ytdl-asset-controls";

    if (subOptions.length) {
      const select = document.createElement("select");
      select.className = "ytdl-asset-select";
      select.setAttribute("aria-label", "Subtitle language");
      for (const opt of subOptions) {
        const optionEl = document.createElement("option");
        optionEl.value = opt.key;
        optionEl.textContent = opt.label;
        if (selectedOpt && opt.key === selectedOpt.key) optionEl.selected = true;
        select.appendChild(optionEl);
      }
      select.addEventListener("click", (event) => event.stopPropagation());
      select.addEventListener("change", () => {
        state.selectedSubKey = select.value;
      });
      subControls.appendChild(select);
    }

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "ytdl-row-dl-btn";
    dlBtn.setAttribute("aria-label", "Download subtitles");
    dlBtn.title = subOptions.length ? "Download subtitles (.srt)" : "No captions available";
    dlBtn.disabled = !subOptions.length;
    dlBtn.innerHTML = ICON_DOWNLOAD;
    dlBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const chosen =
        subOptions.find((o) => o.key === state.selectedSubKey) ||
        YTDL.pickDefaultSubtitleOption(subOptions);
      if (!chosen) return;
      startAssetDownload({
        assetType: "subtitles",
        lang: chosen.code,
        auto: chosen.auto,
        baseUrl: chosen.baseUrl || subtitleUrlMap.get(chosen.code) || ""
      });
    });

    subControls.appendChild(dlBtn);
    subRow.appendChild(subMain);
    subRow.appendChild(subControls);
    listEl.appendChild(subRow);

    body.appendChild(listEl);
  }

  function syncPremiereUI() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const wrap = panel.querySelector(".ytdl-codec-switch");
    if (!wrap) return;

    const showPremiere = Boolean(state.activeTab === "video" && !state.error);
    wrap.hidden = !showPremiere;
    if (!showPremiere) {
      const indicator = wrap.querySelector(".ytdl-pill-indicator");
      if (indicator) delete indicator.dataset.positioned;
      state.animateCodecSlide = false;
      return;
    }

    let activeCodecEl = null;
    wrap.querySelectorAll(".ytdl-codec-opt").forEach((btn) => {
      const isH264Btn = btn.dataset.codec === "h264";
      const active = isH264Btn ? Boolean(state.premiereReady) : !state.premiereReady;
      btn.classList.toggle("ytdl-active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      if (active) activeCodecEl = btn;
    });
    const animateCodec = state.animateCodecSlide;
    state.animateCodecSlide = false;
    YTDL.syncPillIndicator(wrap, activeCodecEl, "codec-indicator", animateCodec);
  }

  function syncRowsUI() {
    if (state.activeTab === "assets") return;
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const list = YTDL.getTabFormats(state.showAllFormats);
    const formatsById = new Map(list.map((f) => [f.id, f]));
    const clipValidation = YTDL.validateClipState();

    panel.querySelectorAll(".ytdl-body .ytdl-row[data-format-id]").forEach((row) => {
      const format = formatsById.get(row.dataset.formatId);
      if (format) {
        const sub = row.querySelector(".ytdl-row-sub");
        if (sub) {
          const nextSub = YTDL.formatRowSubtext(format, clipValidation);
          if (sub.textContent !== nextSub) sub.textContent = nextSub;
        }
      }
      const blocked = YTDL.isFormatBlocked(format, clipValidation);
      row.disabled = blocked;
      if (format && format.kind === "video" && state.formats && state.formats.ffmpeg === false) {
        row.title = "ffmpeg is required to merge this video with audio";
      } else if (
        format &&
        YTDL.needsPremiereTranscode(format) &&
        state.formats &&
        state.formats.ffmpeg === false
      ) {
        row.title = "ffmpeg is required to transcode to H.264";
      } else if (state.clip.enabled && !clipValidation.valid) {
        row.title = clipValidation.error || "Fix clip timestamps to download";
      } else {
        row.title = row.dataset.baseTitle || "";
      }
    });
  }

  function syncClipUI() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const clipWrap = panel.querySelector(".ytdl-clip");
    if (!clipWrap) return;

    const showClip = Boolean(
      state.formats && !state.loading && !state.error && state.activeTab !== "assets"
    );
    const wasVisible = !clipWrap.hidden;
    clipWrap.hidden = !showClip;
    if (!showClip) {
      if (YTDL.isShortsPage()) {
        document.querySelectorAll(".ytdl-yt-clip-overlay").forEach((node) => node.remove());
      }
      return;
    }

    const duration = YTDL.getVideoDuration();
    const enableCb = clipWrap.querySelector(".ytdl-clip-enable");
    const controls = clipWrap.querySelector(".ytdl-clip-controls");
    const badge = clipWrap.querySelector(".ytdl-clip-badge");
    const startInput = clipWrap.querySelector('.ytdl-clip-input[data-field="start"]');
    const endInput = clipWrap.querySelector('.ytdl-clip-input[data-field="end"]');
    const exactCb = clipWrap.querySelector(".ytdl-clip-exact-cb");
    const errorEl = clipWrap.querySelector(".ytdl-clip-error");

    const enabled = Boolean(state.clip.enabled);
    const prevOpen = controls.dataset.open === "1";
    enableCb.checked = enabled;
    controls.dataset.open = enabled ? "1" : "0";
    controls.setAttribute("aria-hidden", enabled ? "false" : "true");
    controls.querySelectorAll("input, button").forEach((el) => {
      el.tabIndex = enabled ? 0 : -1;
    });

    if (wasVisible && prevOpen !== enabled) {
      YTDL.stopAnim("panel-height");
      panel.style.height = "";
    }

    const thumb = clipWrap.querySelector(".ytdl-clip-thumb");
    if (thumb) {
      const targetTransform = enabled ? "translateX(12px)" : "translateX(0px)";
      if (wasVisible && prevOpen !== enabled) {
        YTDL.runMotion(
          "clip-thumb",
          thumb,
          { transform: targetTransform },
          YTDL.motionSpring ? { type: YTDL.motionSpring, duration: 0.22, bounce: 0.15 } : { duration: 0.15 }
        );
      } else {
        YTDL.stopAnim("clip-thumb");
        thumb.style.transform = targetTransform;
      }
    }

    if (!wasVisible) {
      YTDL.stopAnim("clip-drawer");
      controls.hidden = !enabled;
      controls.style.height = enabled ? "auto" : "0px";
      controls.style.opacity = enabled ? "1" : "0";
    } else if (prevOpen !== enabled) {
      if (enabled) {
        YTDL.animateDrawerOpen(
          "clip-drawer",
          controls,
          () => Boolean(state.clip.enabled),
          updateBodyScrollFade,
          0.22
        );
      } else {
        YTDL.animateDrawerClose(
          "clip-drawer",
          controls,
          () => !state.clip.enabled,
          updateBodyScrollFade
        );
      }
    }
    exactCb.checked = Boolean(state.clip.exactCuts);

    if (startInput.value !== state.clip.start) startInput.value = state.clip.start;
    if (endInput.value !== state.clip.end) endInput.value = state.clip.end;

    startInput.placeholder = YTDL.formatInputTimestamp(0, duration);
    endInput.placeholder = duration !== null ? YTDL.formatInputTimestamp(duration, duration) : "End";

    const validation = YTDL.validateClipState();
    badge.hidden = !(enabled && validation.valid && validation.badgeText);
    badge.textContent = validation.badgeText || "";

    errorEl.hidden = !(enabled && !validation.valid && validation.error);
    errorEl.textContent = validation.error || "";

    const startInvalid =
      enabled && !validation.valid && (validation.errorField === "start" || validation.errorField === "both");
    const endInvalid =
      enabled && !validation.valid && (validation.errorField === "end" || validation.errorField === "both");
    startInput.classList.toggle("ytdl-clip-input-invalid", startInvalid);
    endInput.classList.toggle("ytdl-clip-input-invalid", endInvalid);

    YTDL.syncProgressClipBar();
    syncRowsUI();
    requestAnimationFrame(updateBodyScrollFade);
  }

  function renderContent(panel) {
    updatePanelPosition();

    const sub = panel.querySelector(".ytdl-head-sub");
    if (state.formats && state.formats.title) sub.textContent = state.formats.title;
    else if (state.loading) sub.textContent = "Fetching available formats…";
    else sub.textContent = "YouTube";

    const tabsWrap = panel.querySelector(".ytdl-tabs");
    let activeTabEl = null;
    panel.querySelectorAll(".ytdl-tab").forEach((tab) => {
      const active = tab.dataset.tab === state.activeTab;
      tab.classList.toggle("ytdl-active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      if (active) activeTabEl = tab;
    });
    const animateTabSlide = state.animateTabSlide;
    state.animateTabSlide = false;
    YTDL.syncPillIndicator(tabsWrap, activeTabEl, "tab-indicator", animateTabSlide);

    const banner = panel.querySelector(".ytdl-banner");
    const warnings = [];
    if (state.formats && state.formats.isLive) {
      warnings.push("This is a live stream. Only the current segment can be captured.");
    }
    if (state.formats && state.formats.ffmpeg === false && state.activeTab === "video") {
      warnings.push("ffmpeg is missing, so video-only formats can't be merged with audio.");
    }
    banner.hidden = warnings.length === 0;
    banner.textContent = warnings.join(" ");

    const body = panel.querySelector(".ytdl-body");
    body.textContent = "";

    let staggerEligible = false;
    if (state.loading) {
      for (let index = 0; index < 5; index += 1) {
        const row = document.createElement("div");
        row.className = "ytdl-skeleton";
        row.innerHTML =
          '<span class="ytdl-sk-meta"><span class="ytdl-sk-line"></span><span class="ytdl-sk-line ytdl-sk-short"></span></span><span class="ytdl-sk-action"></span>';
        body.appendChild(row);
      }
    } else if (state.error) {
      body.appendChild(buildErrorState());
    } else if (!state.formats) {
      body.appendChild(buildMessageState("Download", "Open a video and try again."));
    } else if (state.activeTab === "assets") {
      renderAssetsTab(body);
    } else {
      const dedupedList = YTDL.getTabFormats(false);
      const rawList = YTDL.getTabFormats(true);
      const list = state.showAllFormats ? rawList : dedupedList;

      if (!list.length) {
        body.appendChild(
          buildMessageState(
            "Nothing here",
            state.activeTab === "audio"
              ? "No separate audio track is available for this video."
              : "No video track is available for this video."
          )
        );
      } else {
        const listEl = document.createElement("div");
        listEl.className = "ytdl-list";
        list.forEach((format) => listEl.appendChild(buildRow(format)));
        body.appendChild(listEl);
        staggerEligible = true;

        if (rawList.length > dedupedList.length || state.showAllFormats) {
          const toggleAllBtn = document.createElement("button");
          toggleAllBtn.type = "button";
          toggleAllBtn.className = "ytdl-show-all";
          toggleAllBtn.textContent = state.showAllFormats
            ? "Show recommended formats"
            : `Show all formats (${rawList.length})`;
          toggleAllBtn.addEventListener("click", () => {
            state.showAllFormats = !state.showAllFormats;
            render();
          });
          body.appendChild(toggleAllBtn);
        }
      }
    }

    const animateBody = state.animateTabBody;
    state.animateTabBody = false;
    const shouldStagger = state.staggerNextRows && staggerEligible;
    if (staggerEligible || !state.loading) {
      state.staggerNextRows = false;
    }

    if (animateBody && body.firstElementChild) {
      YTDL.runMotion(
        "tab-body",
        body.firstElementChild,
        { opacity: [0, 1], transform: ["translateY(4px)", "translateY(0px)"] },
        { duration: 0.16, ease: "easeOut" }
      );
    } else if (shouldStagger) {
      const rows = Array.from(body.querySelectorAll(".ytdl-row")).slice(0, 5);
      rows.forEach((row, index) => {
        YTDL.runMotion(
          `row-stagger-${index}`,
          row,
          { opacity: [0, 1], transform: ["translateY(6px)", "translateY(0px)"] },
          { duration: 0.18, delay: index * 0.02, ease: [0.2, 0, 0, 1] }
        );
      });
    }

    renderFooter();
    syncPremiereUI();
    syncClipUI();
    syncRowsUI();
    requestAnimationFrame(updateBodyScrollFade);
  }

  function render() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;

    const shouldAnimateHeight = Boolean(
      state.open &&
      !panel.hidden &&
      panel.dataset.hasRendered === "1" &&
      YTDL.hasMotion()
    );

    if (!shouldAnimateHeight) {
      YTDL.stopAnim("panel-height");
      panel.style.height = "";
      renderContent(panel);
      if (state.open && !panel.hidden) {
        panel.dataset.hasRendered = "1";
      }
      return;
    }

    YTDL.stopAnim("panel-height");
    const fromHeight = panel.offsetHeight;
    panel.style.height = "";
    renderContent(panel);
    const toHeight = panel.offsetHeight;

    if (fromHeight > 0 && toHeight > 0 && Math.abs(toHeight - fromHeight) > 2) {
      YTDL.animatePanelHeight(panel, fromHeight, toHeight, updateBodyScrollFade);
    }
  }

  function renderFooter() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const foot = panel.querySelector(".ytdl-foot");
    const footInner = panel.querySelector(".ytdl-foot-inner");
    const label = panel.querySelector(".ytdl-progress-label");
    const pct = panel.querySelector(".ytdl-progress-pct");
    const fill = panel.querySelector(".ytdl-progress-fill");
    const cancel = panel.querySelector(".ytdl-cancel");
    const openFolder = panel.querySelector(".ytdl-open-folder");

    if (!state.job) {
      foot.dataset.jobState = "";
      if (foot.hidden) return;
      YTDL.stopAnim("panel-height");
      panel.style.height = "";
      YTDL.animateDrawerClose("foot-drawer", foot, () => !state.job);
      return;
    }

    const wasHidden = foot.hidden;
    const prevJobState = foot.dataset.jobState || "";
    const job = state.job;
    foot.dataset.jobState = job.state || "";

    const cancellable =
      job.active &&
      (job.state === "starting" ||
        job.state === "clipping" ||
        job.state === "downloading" ||
        job.state === "processing" ||
        job.state === "transcoding");
    cancel.hidden = !cancellable;
    if (openFolder) {
      openFolder.hidden = job.state !== "saved";
    }

    let text = "";
    let indeterminate = false;
    let percent = Math.max(0, Math.min(100, job.percent || 0));

    switch (job.state) {
      case "starting":
        text = `Preparing ${job.label}…`;
        indeterminate = true;
        break;
      case "clipping":
      case "downloading": {
        const extras = [];
        if (job.speed) extras.push(job.speed);
        if (job.eta) extras.push(`ETA ${job.eta}`);
        const verb = job.state === "clipping" ? "Clipping" : "Downloading";
        text = `${verb} ${job.label}${extras.length ? " · " + extras.join(" · ") : ""}`;
        indeterminate = percent <= 0 && !job.speed && !job.eta;
        break;
      }
      case "processing":
        text = job.isClip ? "Merging & finalizing clip…" : "Merging audio and video…";
        indeterminate = true;
        break;
      case "transcoding": {
        const extras = [];
        if (job.speed) extras.push(job.speed);
        if (job.eta) extras.push(`ETA ${job.eta}`);
        const stage = job.stageLabel || "Transcoding to H.264…";
        text = `${stage}${extras.length ? " · " + extras.join(" · ") : ""}`;
        indeterminate = percent <= 0 && !job.speed && !job.eta;
        break;
      }
      case "done":
      case "saving":
        text = "Saving via Chrome Downloads…";
        indeterminate = true;
        break;
      case "saved":
        text = "Saved to Downloads";
        percent = 100;
        break;
      case "cancelled":
        text = "Download cancelled";
        break;
      case "error":
        text = job.error || "Download failed";
        break;
      default:
        text = "Working…";
        indeterminate = true;
    }

    label.textContent = text;
    const showPct =
      job.state === "saved" ||
      ((job.state === "downloading" || job.state === "clipping" || job.state === "transcoding") &&
        percent > 0);
    pct.textContent = showPct ? `${Math.round(percent)}%` : "";

    YTDL.animateProgressFill(fill, percent, indeterminate);

    if (wasHidden) {
      YTDL.stopAnim("panel-height");
      panel.style.height = "";
      YTDL.animateDrawerOpen("foot-drawer", foot, () => Boolean(state.job), updateBodyScrollFade, 0.2);
    } else if (prevJobState !== "saved" && job.state === "saved" && footInner) {
      YTDL.runMotion(
        "foot-content",
        footInner,
        { opacity: [0.35, 1], transform: ["translateY(2px)", "translateY(0px)"] },
        { duration: 0.18, ease: "easeOut" }
      );
    }
  }

  async function launchDownloadJob(label, isClip, payload) {
    if (state.job && state.job.active) {
      showToast("A download is already in progress", true);
      return;
    }

    const job = {
      active: true,
      id: null,
      downloadId: null,
      label,
      isClip,
      percent: 0,
      state: "starting",
      speed: "",
      eta: "",
      stageLabel: "",
      filename: "",
      filePath: ""
    };
    state.job = job;
    YTDL.updateButtonBusy();
    renderFooter();

    const response = await YTDL.send(payload);

    if (state.job !== job) return;

    if (!response.ok) {
      if (job.active) failJob(response.error, response.code);
      return;
    }

    const jobId = response.data && response.data.jobId;
    if (!jobId) {
      if (job.active) failJob("The companion returned an invalid response");
      return;
    }

    job.id = jobId;
    if (!job.active) {
      YTDL.send({ type: "YTDL_CANCEL", jobId });
    }
  }

  async function startAssetDownload({ assetType, lang = "", auto = false, baseUrl = "" }) {
    const label = assetType === "thumbnail" ? "Thumbnail (.jpg)" : `Subtitles (${lang}.srt)`;
    if (assetType === "subtitles" && baseUrl) {
      try {
        const srt = await tryFetchSrtInBrowser(baseUrl);
        if (srt) {
          const title = (state.formats && state.formats.title) || "youtube-subtitles";
          const filename = `${title.slice(0, 120)} [${state.videoId || "video"}].${lang}.srt`;
          const res = await YTDL.send({
            type: "YTDL_SAVE_TEXT_ASSET",
            filename,
            content: srt
          });
          if (res && res.ok) {
            state.job = {
              active: false,
              id: null,
              downloadId: res.data && typeof res.data.downloadId === "number" ? res.data.downloadId : null,
              label,
              isClip: false,
              percent: 100,
              state: "saved",
              speed: "",
              eta: "",
              stageLabel: "",
              filename: (res.data && res.data.filename) || filename,
              filePath: (res.data && res.data.filePath) || ""
            };
            markSaved();
            return;
          }
        }
      } catch {}
    }
    return launchDownloadJob(label, false, {
      type: "YTDL_DOWNLOAD_ASSET",
      url: YTDL.videoUrlFor(state.videoId),
      assetType,
      lang,
      auto: Boolean(auto)
    });
  }

  async function startDownload(format) {
    if (state.job && state.job.active) {
      showToast("A download is already in progress", true);
      return;
    }
    if (format.kind === "video" && state.formats && state.formats.ffmpeg === false) {
      showToast("ffmpeg is required to merge video with audio", true);
      return;
    }
    if (YTDL.needsPremiereTranscode(format) && state.formats && state.formats.ffmpeg === false) {
      showToast("ffmpeg is required to transcode to H.264", true);
      return;
    }

    const clipValidation = YTDL.validateClipState();
    if (clipValidation.active && !clipValidation.valid) {
      showToast(clipValidation.error || "Fix clip timestamps before downloading", true);
      return;
    }

    const baseLabel =
      format.kind === "audio"
        ? `${YTDL.audioLabel(format)} audio`
        : `${YTDL.resolutionTier(format).label}${format.fps && format.fps > 30 ? ` ${Math.round(format.fps)}fps` : ""}`;
    const label = clipValidation.active ? `${baseLabel} · clip` : baseLabel;

    const payload = {
      type: "YTDL_START",
      url: YTDL.videoUrlFor(state.videoId),
      formatId: format.id,
      kind: format.kind,
      ext: format.ext,
      title: (state.formats && state.formats.title) || "",
      premiereReady: Boolean(state.premiereReady),
      vcodec: format.vcodec || "",
      acodec: format.acodec || ""
    };
    if (clipValidation.active && clipValidation.clip) {
      payload.clip = clipValidation.clip;
      const duration = YTDL.getVideoDuration();
      if (duration) payload.duration = duration;
    }

    return launchDownloadJob(label, clipValidation.active, payload);
  }

  function markSaved() {
    if (!state.job) return;
    const savedJob = state.job;
    savedJob.active = false;
    savedJob.state = "saved";
    savedJob.percent = 100;
    YTDL.updateButtonBusy();
    renderFooter();
    showToast("Saved to Downloads");
    setTimeout(() => {
      if (state.job === savedJob && savedJob.state === "saved") {
        state.job = null;
        renderFooter();
      }
    }, 8000);
  }

  function markCancelled() {
    if (!state.job) return;
    const cancelledJob = state.job;
    cancelledJob.active = false;
    cancelledJob.state = "cancelled";
    YTDL.updateButtonBusy();
    renderFooter();
    showToast("Download cancelled");
    setTimeout(() => {
      if (state.job === cancelledJob && cancelledJob.state === "cancelled") {
        state.job = null;
        renderFooter();
      }
    }, 4000);
  }

  async function cancelJob() {
    const job = state.job;
    if (!job || !job.active) return;
    const jobId = job.id;
    job.active = false;
    job.state = "cancelled";
    YTDL.updateButtonBusy();
    renderFooter();
    if (jobId) {
      await YTDL.send({ type: "YTDL_CANCEL", jobId });
    }
    if (state.job === job) markCancelled();
  }

  function failJob(error) {
    if (state.job) {
      state.job.active = false;
      state.job.state = "error";
      state.job.error = errorText(error);
    }
    YTDL.updateButtonBusy();
    renderFooter();
    showToast(errorText(error), true);
  }

  YTDL.showToast = showToast;
  YTDL.updatePanelPosition = updatePanelPosition;
  YTDL.updateBodyScrollFade = updateBodyScrollFade;
  YTDL.ensurePanel = ensurePanel;
  YTDL.togglePanel = togglePanel;
  YTDL.closePanel = closePanel;
  YTDL.loadFormats = loadFormats;
  YTDL.render = render;
  YTDL.renderFooter = renderFooter;
  YTDL.syncPremiereUI = syncPremiereUI;
  YTDL.syncRowsUI = syncRowsUI;
  YTDL.syncClipUI = syncClipUI;
  YTDL.startDownload = startDownload;
  YTDL.startAssetDownload = startAssetDownload;
  YTDL.cancelJob = cancelJob;
  YTDL.markSaved = markSaved;
  YTDL.markCancelled = markCancelled;
  YTDL.failJob = failJob;
})();
