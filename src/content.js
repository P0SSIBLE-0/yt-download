(() => {
  "use strict";
  if (window.__ytdlLoaded) return;
  window.__ytdlLoaded = true;

  const ICON_DOWNLOAD =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/></svg>';
  const ICON_CLOSE =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
  const ICON_CHECK =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
  const ICON_ALERT =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 1 21h22L12 2zm1 15h-2v-2h2v2zm0-4h-2V8h2v5z"/></svg>';
  const ICON_CLOUD_OFF =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.35 10.04A7.49 7.49 0 0 0 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46A5.5 5.5 0 0 1 17.5 10H19a3.5 3.5 0 0 1 1.96 6.39l1.42 1.42A5.49 5.49 0 0 0 19.35 10zM3.27 2.5 2 3.77l2.1 2.1A5.5 5.5 0 0 0 6.5 17H17l1.73 1.73 1.27-1.27L3.27 2.5zM6.5 15a3.5 3.5 0 0 1-.35-6.98l6.4 6.4V15H6.5z"/></svg>';
  const FAVICON_URL = chrome.runtime.getURL("icons/favicon.svg");

  const PREMIERE_STORAGE_KEY = "ytdlPremiereReady";

  const state = {
    videoId: null,
    panel: null,
    open: false,
    formats: null,
    activeTab: "video",
    selectedFormatId: null,
    manualSelection: false,
    premiereReady: false,
    premiereLoaded: false,
    loading: false,
    error: null,
    errorCode: null,
    job: null,
    loadToken: 0,
    clip: {
      enabled: false,
      start: "",
      end: "",
      exactCuts: true
    }
  };

  let bgPort = null;
  let clientReqSeq = 0;
  let warmTimer = null;
  let clipDragState = null;
  let lastClipDragAt = 0;
  let premiereLoadPromise = null;
  const pendingResponses = new Map();

  function loadPremiereSetting() {
    if (state.premiereLoaded) return Promise.resolve(state.premiereReady);
    if (premiereLoadPromise) return premiereLoadPromise;
    premiereLoadPromise = new Promise((resolve) => {
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
          chrome.storage.local.get({ [PREMIERE_STORAGE_KEY]: false }, (items) => {
            if (chrome.runtime && chrome.runtime.lastError) {
              state.premiereLoaded = true;
              resolve(state.premiereReady);
              return;
            }
            state.premiereReady = Boolean(items && items[PREMIERE_STORAGE_KEY]);
            state.premiereLoaded = true;
            resolve(state.premiereReady);
          });
          return;
        }
      } catch {}
      state.premiereLoaded = true;
      resolve(state.premiereReady);
    });
    return premiereLoadPromise;
  }

  function savePremiereSetting(enabled) {
    state.premiereReady = Boolean(enabled);
    state.premiereLoaded = true;
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [PREMIERE_STORAGE_KEY]: state.premiereReady });
      }
    } catch {}
  }

  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes[PREMIERE_STORAGE_KEY]) return;
        const nextVal = Boolean(changes[PREMIERE_STORAGE_KEY].newValue);
        if (nextVal === state.premiereReady) return;
        state.premiereReady = nextVal;
        state.premiereLoaded = true;
        if (state.premiereReady && state.activeTab === "video" && !state.manualSelection) {
          state.selectedFormatId = null;
        }
        if (state.open) {
          syncPremiereUI();
          syncSelectionUI();
        }
      });
    }
  } catch {}

  const FORMATS_TTL = 5 * 60 * 1000;
  const formatsCache = new Map();
  const formatRequests = new Map();

  function cachedFormats(videoId) {
    const entry = formatsCache.get(videoId);
    if (!entry) return null;
    if (Date.now() - entry.at > FORMATS_TTL) {
      formatsCache.delete(videoId);
      return null;
    }
    return entry.data;
  }

  function fetchFormats(videoId) {
    const cached = cachedFormats(videoId);
    if (cached) return Promise.resolve({ ok: true, data: cached });

    const existing = formatRequests.get(videoId);
    if (existing) return existing;

    const request = send({
      type: "YTDL_FORMATS",
      url: `https://www.youtube.com/watch?v=${videoId}`
    })
      .then((response) => {
        if (response.ok && response.data && Array.isArray(response.data.formats)) {
          if (formatsCache.size >= 30) {
            formatsCache.delete(formatsCache.keys().next().value);
          }
          formatsCache.set(videoId, { data: response.data, at: Date.now() });
        }
        return response;
      })
      .finally(() => {
        formatRequests.delete(videoId);
      });

    formatRequests.set(videoId, request);
    return request;
  }

  function scheduleWarmFormats() {
    if (warmTimer) {
      clearTimeout(warmTimer);
      warmTimer = null;
    }
    if (!isWatchPage()) return;
    const videoId = currentVideoId();
    if (!videoId || cachedFormats(videoId) || formatRequests.has(videoId)) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (isWatchPage() && currentVideoId() === videoId && !cachedFormats(videoId)) {
        fetchFormats(videoId);
      }
    }, 350);
  }

  function handleJobEvent(msg) {
    const job = state.job;
    if (!job) return;
    if (job.id && msg.jobId && job.id !== msg.jobId) return;

    switch (msg.event) {
      case "progress": {
        if (!job.active) return;
        const data = msg.data || {};
        if (msg.jobId && !job.id) job.id = msg.jobId;
        job.percent = Number(data.percent) || 0;
        job.state = data.state || "downloading";
        job.speed = data.speed || "";
        job.eta = data.eta || "";
        job.stageLabel = data.stageLabel || "";
        renderFooter();
        break;
      }

      case "saving": {
        if (!job.active) return;
        const data = msg.data || {};
        if (msg.jobId && !job.id) job.id = msg.jobId;
        job.state = "saving";
        job.percent = 100;
        job.speed = "";
        job.eta = "";
        if (data.filename) job.filename = data.filename;
        renderFooter();
        break;
      }

      case "saved":
      case "done": {
        if (!job.active && job.state !== "saving") return;
        const data = msg.data || {};
        if (msg.jobId && !job.id) job.id = msg.jobId;
        if (data.filename) job.filename = data.filename;
        if (data.filePath) job.filePath = data.filePath;
        if (typeof msg.downloadId === "number") job.downloadId = msg.downloadId;
        else if (typeof data.downloadId === "number") job.downloadId = data.downloadId;
        markSaved();
        break;
      }

      case "cancelled":
        markCancelled();
        break;

      case "error":
        if (job.active) {
          failJob(msg.error || "Download failed", msg.code);
        }
        break;

      default:
        break;
    }
  }

  function ensureBgPort() {
    if (bgPort) return bgPort;
    try {
      const port = chrome.runtime.connect({ name: "ytdl-content" });
      port.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "YTDL_RESPONSE" && msg.clientRequestId) {
          const entry = pendingResponses.get(msg.clientRequestId);
          if (entry) {
            pendingResponses.delete(msg.clientRequestId);
            entry.resolve(msg.response || { ok: false, error: "no_response" });
          }
          return;
        }
        if (msg.type === "YTDL_JOB_EVENT") {
          handleJobEvent(msg);
        }
      });

      port.onDisconnect.addListener(() => {
        if (bgPort === port) bgPort = null;
        for (const [, entry] of pendingResponses) {
          entry.resolve({ ok: false, error: "Extension service worker disconnected" });
        }
        pendingResponses.clear();
        if (state.job && state.job.active) {
          failJob("Extension connection lost");
        }
      });

      bgPort = port;
      return port;
    } catch {
      return null;
    }
  }

  function send(message) {
    const port = ensureBgPort();
    if (port) {
      return new Promise((resolve) => {
        const clientRequestId = `c-${++clientReqSeq}`;
        pendingResponses.set(clientRequestId, { resolve });
        try {
          port.postMessage({ ...message, clientRequestId });
        } catch (err) {
          pendingResponses.delete(clientRequestId);
          bgPort = null;
          resolve({ ok: false, error: String(err) });
        }
      });
    }

    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: false, error: "no_response" });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function currentVideoId() {
    try {
      return new URL(location.href).searchParams.get("v") || "";
    } catch {
      return "";
    }
  }

  function isWatchPage() {
    return location.pathname === "/watch" && Boolean(currentVideoId());
  }

  function resetClipState() {
    if (clipDragState) finishClipDrag();
    state.clip.enabled = false;
    state.clip.start = "";
    state.clip.end = "";
    state.clip.exactCuts = true;
  }

  function getVideoDuration() {
    const video = document.querySelector("video.html5-main-video");
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      return video.duration;
    }
    const metaDuration = state.formats && Number(state.formats.duration);
    if (Number.isFinite(metaDuration) && metaDuration > 0) {
      return metaDuration;
    }
    return null;
  }

  function formatHMS(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatInputTimestamp(seconds, duration) {
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    const useHours = (Number.isFinite(duration) && duration >= 3600) || sec >= 3600;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return useHours ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatDurationBadge(seconds) {
    const sec = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function parseTimestamp(raw, { allowInf = false } = {}) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return { empty: true, inf: false, seconds: null };
    if (allowInf && /^inf$/i.test(text)) return { empty: false, inf: true, seconds: null };

    if (/^\d+$/.test(text)) {
      const seconds = Number(text);
      if (!Number.isSafeInteger(seconds) || seconds < 0) return { error: true };
      return { empty: false, inf: false, seconds };
    }

    const parts = text.split(":");
    if (parts.length === 2 || parts.length === 3) {
      if (parts.some((p, i) => !/^\d{1,2}$/.test(p) && !(i === 0 && /^\d+$/.test(p)))) {
        return { error: true };
      }
      const nums = parts.map((p) => Number(p));
      let h = 0;
      let m = 0;
      let s = 0;
      if (parts.length === 2) {
        [m, s] = nums;
      } else {
        [h, m, s] = nums;
        if (m >= 60) return { error: true };
      }
      if (s >= 60) return { error: true };
      return { empty: false, inf: false, seconds: h * 3600 + m * 60 + s };
    }

    return { error: true };
  }

  function validateClipState() {
    if (!state.clip.enabled) {
      return { active: false, valid: true, error: null, errorField: null, badgeText: "", clip: null };
    }
    if (state.formats && state.formats.ffmpeg === false) {
      return {
        active: true,
        valid: false,
        error: "ffmpeg is required for clip/trim downloads.",
        errorField: null,
        badgeText: "",
        clip: null
      };
    }

    const startParsed = parseTimestamp(state.clip.start);
    if (startParsed.error) {
      return {
        active: true,
        valid: false,
        error: "Invalid start time (use SS, MM:SS, or HH:MM:SS)",
        errorField: "start",
        badgeText: "",
        clip: null
      };
    }

    const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
    if (endParsed.error) {
      return {
        active: true,
        valid: false,
        error: "Invalid end time (use SS, MM:SS, or HH:MM:SS)",
        errorField: "end",
        badgeText: "",
        clip: null
      };
    }

    const startSec = startParsed.empty ? 0 : startParsed.seconds;
    const endSec = endParsed.empty || endParsed.inf ? null : endParsed.seconds;
    const duration = getVideoDuration();

    if (duration !== null) {
      if (!startParsed.empty && startSec > duration) {
        return {
          active: true,
          valid: false,
          error: `Start exceeds video duration (${formatInputTimestamp(duration, duration)})`,
          errorField: "start",
          badgeText: "",
          clip: null
        };
      }
      if (endSec !== null && endSec > duration) {
        return {
          active: true,
          valid: false,
          error: `End exceeds video duration (${formatInputTimestamp(duration, duration)})`,
          errorField: "end",
          badgeText: "",
          clip: null
        };
      }
    }

    if (endSec !== null && startSec >= endSec) {
      return {
        active: true,
        valid: false,
        error: "Start time must be before end time",
        errorField: "both",
        badgeText: "",
        clip: null
      };
    }

    if (endSec === null && duration !== null && startSec >= duration) {
      return {
        active: true,
        valid: false,
        error: "Start time must be before video end",
        errorField: "start",
        badgeText: "",
        clip: null
      };
    }

    let badgeText = "";
    if (endSec !== null) {
      badgeText = formatDurationBadge(endSec - startSec);
    } else if (duration !== null) {
      badgeText = formatDurationBadge(Math.max(0, duration - startSec));
    } else {
      badgeText = startSec === 0 ? "Full" : "To end";
    }

    return {
      active: true,
      valid: true,
      error: null,
      errorField: null,
      badgeText,
      clip: {
        start: formatHMS(startSec),
        end: endSec === null ? "inf" : formatHMS(endSec),
        exactCuts: Boolean(state.clip.exactCuts)
      }
    };
  }

  function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return "size unknown";
    const units = ["B", "KB", "MB", "GB"];
    let value = Number(bytes);
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    const rounded = index === 0 || value >= 10 ? Math.round(value) : value.toFixed(1);
    return `${rounded} ${units[index]}`;
  }

  function audioLabel(format) {
    const kbps = Math.round(format.abr || format.tbr || 0);
    return kbps ? `${kbps}k` : format.formatNote || "Audio";
  }

  function effectiveHeight(format) {
    const w = Number(format && format.width) || 0;
    const h = Number(format && format.height) || 0;
    return w && h ? Math.min(w, h) : h;
  }

  function isH264Format(format) {
    if (!format || format.kind === "audio") return false;
    return /^(?:avc1|avc|h264)\b/i.test(String(format.vcodec || "").trim());
  }

  function needsPremiereTranscode(format) {
    if (!state.premiereReady || !format || format.kind === "audio") return false;
    return !isH264Format(format) || effectiveHeight(format) > 1080;
  }

  function isFormatBlocked(format, clipValidation) {
    if (!format) return true;
    const isAudio = format.kind === "audio";
    const missingFfmpegMerge =
      !isAudio && format.kind === "video" && state.formats && state.formats.ffmpeg === false;
    const missingFfmpegTranscode =
      !isAudio &&
      needsPremiereTranscode(format) &&
      state.formats &&
      state.formats.ffmpeg === false;
    const clipBlocked = Boolean(state.clip.enabled && clipValidation && !clipValidation.valid);
    return Boolean(missingFfmpegMerge || missingFfmpegTranscode || clipBlocked);
  }

  function pickDefaultFormat(list) {
    if (!Array.isArray(list) || !list.length) return null;
    const ffmpegMissing = state.formats && state.formats.ffmpeg === false;
    if (state.activeTab === "video" && state.premiereReady) {
      const nativeH264 = list.find(
        (f) =>
          isH264Format(f) &&
          effectiveHeight(f) <= 1080 &&
          (!ffmpegMissing || f.kind === "av")
      );
      if (nativeH264) return nativeH264;
    }
    const usable = list.find(
      (f) =>
        !ffmpegMissing ||
        f.kind === "audio" ||
        (f.kind === "av" && !needsPremiereTranscode(f))
    );
    return usable || list[0];
  }

  function resolveSelectedFormat(list) {
    if (!Array.isArray(list) || !list.length) {
      state.selectedFormatId = null;
      return null;
    }
    if (state.selectedFormatId) {
      const existing = list.find((f) => f.id === state.selectedFormatId);
      if (existing) return existing;
    }
    const picked = pickDefaultFormat(list);
    state.selectedFormatId = picked ? picked.id : null;
    return picked;
  }

  function codecLabel(format) {
    const codec = format.kind === "audio" ? format.acodec : format.vcodec;
    const text = String(codec || "");
    if (/opus/i.test(text)) return "OPUS";
    if (/mp4a|aac/i.test(text)) return "AAC";
    if (/av01/i.test(text)) return "AV1";
    if (/vp9|vp09/i.test(text)) return "VP9";
    if (/avc|h264/i.test(text)) return "H.264";
    return text.split(".")[0].toUpperCase() || (format.kind === "audio" ? "AUDIO" : "VIDEO");
  }

  function resolutionBadge(format) {
    if (format.kind === "audio") return null;
    const w = Number(format.width) || 0;
    const h = Number(format.height) || 0;
    if (!w && !h) return null;
    const shortEdge = w && h ? Math.min(w, h) : h;
    const longEdge = w && h ? Math.max(w, h) : w;
    if (shortEdge >= 4320 || longEdge >= 7680) return { label: "8K", cls: "ytdl-chip-uhd" };
    if (shortEdge >= 2160 || longEdge >= 3840) return { label: "4K", cls: "ytdl-chip-uhd" };
    if (shortEdge >= 1440 || longEdge >= 2560) return { label: "2K", cls: "ytdl-chip-qhd" };
    if (shortEdge >= 1080 || longEdge >= 1920) return { label: "FULL HD", cls: "ytdl-chip-fhd" };
    if (shortEdge >= 720 || longEdge >= 1280) return { label: "HD", cls: "ytdl-chip-hd" };
    if (shortEdge >= 480 || longEdge >= 854) return { label: "SD", cls: "ytdl-chip-sd" };
    return null;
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

  function ensureButton() {
    if (state.panel && !state.panel.isConnected) {
      state.panel = null;
      state.open = false;
    }
    if (!isWatchPage()) {
      document.querySelectorAll(".ytdl-button, .ytdl-yt-clip-overlay").forEach((node) => node.remove());
      return;
    }
    if (document.querySelector("ytd-miniplayer[active]")) {
      document.querySelectorAll(".ytdl-button, .ytdl-yt-clip-overlay").forEach((node) => node.remove());
      if (state.open) closePanel();
      return;
    }
    const activeId = currentVideoId();
    if (state.videoId && activeId && state.videoId !== activeId) {
      onNavigate();
      return;
    }
    syncProgressClipBar();
    const controls = document.querySelector("#movie_player .ytp-right-controls");
    if (!controls) return;
    let button = controls.querySelector(".ytdl-button");
    if (button) return;
    button = document.createElement("button");
    button.type = "button";
    button.className = "ytp-button ytdl-button";
    button.title = "Download";
    button.setAttribute("aria-label", "Download");
    button.innerHTML = ICON_DOWNLOAD;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePanel();
    });
    const settings = controls.querySelector(".ytp-settings-button");
    if (settings && settings.parentElement) {
      settings.parentElement.insertBefore(button, settings);
    } else {
      const right = controls.querySelector(".ytp-right-controls-right");
      (right || controls).appendChild(button);
    }
    updateButtonBusy();
  }

  function updateButtonBusy() {
    const button = document.querySelector(".ytdl-button");
    if (!button) return;
    button.classList.toggle("ytdl-busy", Boolean(state.loading || (state.job && state.job.active)));
  }

  function ensurePanel() {
    const player = document.querySelector("#movie_player");
    if (!player) return null;
    let panel = player.querySelector(".ytdl-panel");
    if (panel) return panel;

    panel = document.createElement("div");
    panel.className = "ytdl-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Download options");
    panel.hidden = true;
    panel.innerHTML = `
      <div class="ytdl-head">
        <img class="ytdl-head-icon" src="" alt="">
        <div class="ytdl-head-text">
          <h2 class="ytdl-head-title">Download</h2>
          <p class="ytdl-head-sub"></p>
        </div>
        <button class="ytdl-close" type="button" aria-label="Close">${ICON_CLOSE}</button>
      </div>
      <div class="ytdl-tabs" role="tablist" aria-label="Download type">
        <button class="ytdl-tab" type="button" role="tab" data-tab="video">Video<span class="ytdl-tab-count"></span></button>
        <button class="ytdl-tab" type="button" role="tab" data-tab="audio">Audio<span class="ytdl-tab-count"></span></button>
      </div>
      <div class="ytdl-premiere" hidden>
        <div class="ytdl-premiere-bar">
          <label class="ytdl-premiere-toggle" title="Ensure video imports cleanly into Adobe Premiere Pro (H.264 MP4; auto-transcodes VP9/AV1)">
            <input class="ytdl-premiere-enable" type="checkbox">
            <span class="ytdl-clip-switch" aria-hidden="true"></span>
            <span class="ytdl-premiere-title">Premiere-Ready (H.264)</span>
          </label>
          <span class="ytdl-premiere-tag">MP4</span>
        </div>
      </div>
      <div class="ytdl-clip" hidden>
        <div class="ytdl-clip-bar">
          <label class="ytdl-clip-toggle">
            <input class="ytdl-clip-enable" type="checkbox">
            <span class="ytdl-clip-switch" aria-hidden="true"></span>
            <span class="ytdl-clip-title">Clip / Trim</span>
          </label>
          <span class="ytdl-clip-badge" hidden></span>
        </div>
        <div class="ytdl-clip-controls" hidden>
          <div class="ytdl-clip-row">
            <div class="ytdl-clip-field">
              <span class="ytdl-clip-label">Start</span>
              <div class="ytdl-clip-input-wrap">
                <input class="ytdl-clip-input" data-field="start" type="text" spellcheck="false" autocomplete="off" placeholder="00:00" aria-label="Clip start time">
                <button class="ytdl-clip-now" data-field="start" type="button" title="Use current video time">Now</button>
              </div>
            </div>
            <div class="ytdl-clip-field">
              <span class="ytdl-clip-label">End</span>
              <div class="ytdl-clip-input-wrap">
                <input class="ytdl-clip-input" data-field="end" type="text" spellcheck="false" autocomplete="off" placeholder="End" aria-label="Clip end time">
                <button class="ytdl-clip-now" data-field="end" type="button" title="Use current video time">Now</button>
              </div>
            </div>
          </div>
          <label class="ytdl-clip-exact">
            <input class="ytdl-clip-exact-cb" type="checkbox" checked>
            <span>Exact cuts (re-encode)</span>
          </label>
          <p class="ytdl-clip-error" role="alert" hidden></p>
        </div>
      </div>
      <div class="ytdl-banner" role="status" hidden></div>
      <div class="ytdl-body"></div>
      <div class="ytdl-action-bar" hidden>
        <span class="ytdl-selected-info"></span>
        <div class="ytdl-action-right">
          <span class="ytdl-transcode-badge" hidden>Will transcode to H.264</span>
          <button class="ytdl-download-btn" type="button">
            ${ICON_DOWNLOAD}
            <span>Download</span>
          </button>
        </div>
      </div>
      <div class="ytdl-foot" hidden>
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
    `;
    panel.querySelector(".ytdl-head-icon").src = FAVICON_URL;

    ["click", "dblclick", "mousedown", "pointerdown", "contextmenu", "keydown", "keypress", "keyup"].forEach((name) => {
      panel.addEventListener(name, (event) => event.stopPropagation());
    });

    panel.querySelector(".ytdl-close").addEventListener("click", closePanel);

    panel.querySelectorAll(".ytdl-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        if (state.activeTab === tab.dataset.tab) return;
        state.activeTab = tab.dataset.tab;
        state.selectedFormatId = null;
        state.manualSelection = false;
        render();
      });
    });

    const premiereEnable = panel.querySelector(".ytdl-premiere-enable");
    premiereEnable.addEventListener("change", () => {
      savePremiereSetting(premiereEnable.checked);
      if (state.premiereReady && state.activeTab === "video" && !state.manualSelection) {
        state.selectedFormatId = null;
      }
      syncPremiereUI();
      syncSelectionUI(true);
    });

    panel.querySelector(".ytdl-download-btn").addEventListener("click", () => {
      const selected = resolveSelectedFormat(sortedFormats());
      if (selected) startDownload(selected);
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
        const video = document.querySelector("video.html5-main-video");
        if (!video || !Number.isFinite(video.currentTime)) return;
        const field = btn.dataset.field;
        const formatted = formatInputTimestamp(video.currentTime, getVideoDuration());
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

    panel.querySelector(".ytdl-cancel").addEventListener("click", cancelJob);
    panel.querySelector(".ytdl-open-folder").addEventListener("click", () => {
      const filePath = state.job && state.job.filePath ? state.job.filePath : "";
      const downloadId = state.job && typeof state.job.downloadId === "number" ? state.job.downloadId : null;
      send({ type: "YTDL_OPEN_FOLDER", filePath, downloadId });
    });

    player.appendChild(panel);
    state.panel = panel;
    return panel;
  }

  async function togglePanel() {
    if (state.open) {
      closePanel();
      return;
    }
    const panel = ensurePanel();
    if (!panel) return;
    state.open = true;
    panel.hidden = false;
    await loadPremiereSetting();
    if (!state.open) return;
    if (!state.formats || state.videoId !== currentVideoId()) {
      loadFormats();
    } else {
      if (!state.manualSelection) {
        state.selectedFormatId = null;
      }
      render();
    }
  }

  function closePanel() {
    state.open = false;
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (panel) panel.hidden = true;
  }

  async function loadFormats() {
    const videoId = currentVideoId();
    const token = ++state.loadToken;
    state.videoId = videoId;

    await loadPremiereSetting();
    if (token !== state.loadToken || state.videoId !== videoId) return;

    const cached = cachedFormats(videoId);
    if (cached) {
      state.loading = false;
      state.error = null;
      state.errorCode = null;
      state.formats = cached;
      const hasVideo = cached.formats.some((format) => format.kind !== "audio");
      state.activeTab = hasVideo ? "video" : "audio";
      state.selectedFormatId = null;
      state.manualSelection = false;
      updateButtonBusy();
      render();
      return;
    }

    state.loading = true;
    state.error = null;
    state.errorCode = null;
    state.formats = null;
    state.selectedFormatId = null;
    state.manualSelection = false;
    updateButtonBusy();
    render();

    const response = await fetchFormats(videoId);

    if (token !== state.loadToken || state.videoId !== videoId) return;

    state.loading = false;
    updateButtonBusy();
    if (response.ok && response.data && Array.isArray(response.data.formats)) {
      state.formats = response.data;
      const hasVideo = response.data.formats.some((format) => format.kind !== "audio");
      state.activeTab = hasVideo ? "video" : "audio";
      state.selectedFormatId = null;
      state.manualSelection = false;
    } else {
      state.error = errorText(response.error);
      state.errorCode = response.code || null;
    }
    render();
  }

  function sortedFormats() {
    if (!state.formats) return [];
    const all = state.formats.formats || [];
    const list = all.filter((format) =>
      state.activeTab === "audio" ? format.kind === "audio" : format.kind !== "audio"
    );
    if (state.activeTab === "audio") {
      list.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));
    } else {
      list.sort(
        (a, b) =>
          (b.height || 0) - (a.height || 0) ||
          (b.fps || 0) - (a.fps || 0) ||
          (b.kind === "av" ? 1 : 0) - (a.kind === "av" ? 1 : 0) ||
          (b.tbr || 0) - (a.tbr || 0)
      );
    }
    return list;
  }

  function render() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;

    const sub = panel.querySelector(".ytdl-head-sub");
    if (state.formats && state.formats.title) sub.textContent = state.formats.title;
    else if (state.loading) sub.textContent = "Fetching available formats…";
    else sub.textContent = "YouTube";

    const all = (state.formats && state.formats.formats) || [];
    const videoCount = all.filter((format) => format.kind !== "audio").length;
    const audioCount = all.filter((format) => format.kind === "audio").length;

    panel.querySelectorAll(".ytdl-tab").forEach((tab) => {
      const active = tab.dataset.tab === state.activeTab;
      tab.classList.toggle("ytdl-active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      const count = tab.dataset.tab === "audio" ? audioCount : videoCount;
      tab.querySelector(".ytdl-tab-count").textContent = state.formats ? String(count) : "";
    });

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

    if (state.loading) {
      for (let index = 0; index < 6; index += 1) {
        const row = document.createElement("div");
        row.className = "ytdl-skeleton";
        row.innerHTML =
          '<span class="ytdl-sk-badge"></span><span class="ytdl-sk-meta"><span class="ytdl-sk-line"></span><span class="ytdl-sk-line ytdl-sk-short"></span></span><span class="ytdl-sk-action"></span>';
        body.appendChild(row);
      }
    } else if (state.error) {
      body.appendChild(buildErrorState());
    } else if (!state.formats) {
      body.appendChild(buildMessageState("Download", "Open a video and try again."));
    } else {
      const list = sortedFormats();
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
        list.forEach((format) => body.appendChild(buildRow(format)));
      }
    }

    renderFooter();
    syncPremiereUI();
    syncClipUI();
    syncSelectionUI(true);
  }

  function syncPremiereUI() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const wrap = panel.querySelector(".ytdl-premiere");
    if (!wrap) return;

    const showPremiere = Boolean(state.activeTab === "video" && !state.error);
    wrap.hidden = !showPremiere;
    if (!showPremiere) return;

    const enableCb = wrap.querySelector(".ytdl-premiere-enable");
    if (enableCb) enableCb.checked = Boolean(state.premiereReady);
    wrap.classList.toggle("ytdl-premiere-active", Boolean(state.premiereReady));
  }

  function syncSelectionUI(scrollIntoView = false) {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const actionBar = panel.querySelector(".ytdl-action-bar");
    const selectedInfo = panel.querySelector(".ytdl-selected-info");
    const transcodeBadge = panel.querySelector(".ytdl-transcode-badge");
    const downloadBtn = panel.querySelector(".ytdl-download-btn");
    const list = sortedFormats();
    const canShowFormats = Boolean(state.formats && !state.loading && !state.error && list.length);
    const selected = canShowFormats ? resolveSelectedFormat(list) : null;
    const clipValidation = validateClipState();
    const formatsById = new Map(list.map((f) => [f.id, f]));

    let selectedRow = null;
    panel.querySelectorAll(".ytdl-body .ytdl-row").forEach((row) => {
      const format = formatsById.get(row.dataset.formatId);
      const isSelected = Boolean(selected && format && format.id === selected.id);
      row.classList.toggle("ytdl-row-selected", isSelected);
      row.setAttribute("aria-pressed", isSelected ? "true" : "false");
      if (isSelected) selectedRow = row;

      const blocked = isFormatBlocked(format, clipValidation);
      row.disabled = blocked;
      if (format && format.kind === "video" && state.formats && state.formats.ffmpeg === false) {
        row.title = "ffmpeg is required to merge this video with audio";
      } else if (format && needsPremiereTranscode(format) && state.formats && state.formats.ffmpeg === false) {
        row.title = "ffmpeg is required to transcode to H.264";
      } else if (state.clip.enabled && !clipValidation.valid) {
        row.title = clipValidation.error || "Fix clip timestamps to download";
      } else {
        row.title = row.dataset.baseTitle || "";
      }
    });

    if (scrollIntoView && selectedRow) {
      try {
        selectedRow.scrollIntoView({ block: "nearest" });
      } catch {}
    }

    if (!actionBar) return;
    actionBar.hidden = !selected;
    if (!selected) return;

    if (selectedInfo) {
      const spec =
        selected.kind === "audio"
          ? `${audioLabel(selected)} · ${codecLabel(selected)}`
          : `${selected.height ? `${selected.height}p` : "Video"}${selected.fps && selected.fps > 30 ? ` ${selected.fps}fps` : ""} · ${codecLabel(selected)}`;
      selectedInfo.textContent = spec;
    }

    const willTranscode = needsPremiereTranscode(selected);
    if (transcodeBadge) {
      transcodeBadge.hidden = !willTranscode;
    }

    if (downloadBtn) {
      const blocked = isFormatBlocked(selected, clipValidation);
      downloadBtn.disabled = blocked;
      if (blocked && state.clip.enabled && !clipValidation.valid) {
        downloadBtn.title = clipValidation.error || "Fix clip timestamps to download";
      } else if (blocked && state.formats && state.formats.ffmpeg === false) {
        downloadBtn.title = willTranscode
          ? "ffmpeg is required to transcode to H.264"
          : "ffmpeg is required to merge this video with audio";
      } else {
        downloadBtn.title = "";
      }
    }
  }

  function syncClipUI() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const clipWrap = panel.querySelector(".ytdl-clip");
    if (!clipWrap) return;

    const showClip = Boolean(state.formats && !state.loading && !state.error);
    clipWrap.hidden = !showClip;
    if (!showClip) return;

    const duration = getVideoDuration();
    const enableCb = clipWrap.querySelector(".ytdl-clip-enable");
    const controls = clipWrap.querySelector(".ytdl-clip-controls");
    const badge = clipWrap.querySelector(".ytdl-clip-badge");
    const startInput = clipWrap.querySelector('.ytdl-clip-input[data-field="start"]');
    const endInput = clipWrap.querySelector('.ytdl-clip-input[data-field="end"]');
    const exactCb = clipWrap.querySelector(".ytdl-clip-exact-cb");
    const errorEl = clipWrap.querySelector(".ytdl-clip-error");

    enableCb.checked = Boolean(state.clip.enabled);
    controls.hidden = !state.clip.enabled;
    exactCb.checked = Boolean(state.clip.exactCuts);

    if (startInput.value !== state.clip.start) startInput.value = state.clip.start;
    if (endInput.value !== state.clip.end) endInput.value = state.clip.end;

    startInput.placeholder = formatInputTimestamp(0, duration);
    endInput.placeholder = duration !== null ? formatInputTimestamp(duration, duration) : "End";

    const validation = validateClipState();
    badge.hidden = !(state.clip.enabled && validation.valid && validation.badgeText);
    badge.textContent = validation.badgeText || "";

    errorEl.hidden = !(state.clip.enabled && !validation.valid && validation.error);
    errorEl.textContent = validation.error || "";

    const startInvalid =
      state.clip.enabled && !validation.valid && (validation.errorField === "start" || validation.errorField === "both");
    const endInvalid =
      state.clip.enabled && !validation.valid && (validation.errorField === "end" || validation.errorField === "both");
    startInput.classList.toggle("ytdl-clip-input-invalid", startInvalid);
    endInput.classList.toggle("ytdl-clip-input-invalid", endInvalid);

    panel.querySelectorAll(".ytdl-body .ytdl-row").forEach((row) => {
      const missingFfmpeg =
        row.dataset.needsMerge === "1" && state.formats && state.formats.ffmpeg === false;
      const clipBlocked = state.clip.enabled && !validation.valid;
      row.disabled = Boolean(missingFfmpeg || clipBlocked);
      if (missingFfmpeg) {
        row.title = "ffmpeg is required to merge this video with audio";
      } else if (clipBlocked) {
        row.title = validation.error || "Fix clip timestamps to download";
      } else {
        row.title = row.dataset.baseTitle || "";
      }
    });

    syncProgressClipBar();
    syncSelectionUI(false);
  }

  function ensureProgressClipOverlay(progressBar) {
    let overlay = progressBar.querySelector(".ytdl-yt-clip-overlay");
    if (overlay) return overlay;

    overlay = document.createElement("div");
    overlay.className = "ytdl-yt-clip-overlay";
    overlay.innerHTML = `
      <div class="ytdl-yt-clip-range"></div>
      <div class="ytdl-yt-clip-handle" data-handle="start" role="slider" aria-label="Clip start handle" tabindex="-1">
        <span class="ytdl-yt-clip-tip"></span>
      </div>
      <div class="ytdl-yt-clip-handle" data-handle="end" role="slider" aria-label="Clip end handle" tabindex="-1">
        <span class="ytdl-yt-clip-tip"></span>
      </div>
    `;

    overlay.querySelectorAll(".ytdl-yt-clip-handle").forEach((handleEl) => {
      ["mousedown", "click", "dblclick"].forEach((evt) => {
        handleEl.addEventListener(evt, (event) => {
          event.preventDefault();
          event.stopPropagation();
        });
      });

      handleEl.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        event.preventDefault();
        event.stopPropagation();
        const bar = overlay.closest(".ytp-progress-bar");
        if (!bar) return;

        clipDragState = {
          handle: handleEl.dataset.handle,
          pointerId: event.pointerId,
          progressBar: bar,
          overlay,
          handleEl
        };
        overlay.classList.add("ytdl-yt-clip-dragging");
        handleEl.classList.add("ytdl-yt-clip-handle-active");
        try {
          handleEl.setPointerCapture(event.pointerId);
        } catch {}
        updateClipFromPointer(event.clientX);
      });
    });

    progressBar.appendChild(overlay);
    return overlay;
  }

  function updateClipFromPointer(clientX) {
    if (!clipDragState) return;
    const duration = getVideoDuration();
    if (!duration || duration <= 0) return;

    const rect = clipDragState.progressBar.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;

    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const maxSec = Math.max(1, Math.floor(duration));
    const targetSec = Math.round(ratio * duration);

    if (clipDragState.handle === "start") {
      const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
      const effectiveEnd =
        endParsed.empty || endParsed.inf || endParsed.error
          ? maxSec
          : Math.min(maxSec, endParsed.seconds);
      const upper = Math.max(0, effectiveEnd - 1);
      const clamped = Math.max(0, Math.min(upper, targetSec));
      state.clip.start = formatInputTimestamp(clamped, duration);
    } else {
      const startParsed = parseTimestamp(state.clip.start);
      const effectiveStart =
        startParsed.empty || startParsed.error ? 0 : Math.max(0, startParsed.seconds);
      const lower = Math.min(maxSec, effectiveStart + 1);
      const clamped = Math.max(lower, Math.min(maxSec, targetSec));
      state.clip.end = formatInputTimestamp(clamped, duration);
    }

    syncClipUI();
  }

  function finishClipDrag(event) {
    if (!clipDragState) return;
    if (event && event.pointerId != null && clipDragState.pointerId !== event.pointerId) return;
    clipDragState.overlay.classList.remove("ytdl-yt-clip-dragging");
    clipDragState.handleEl.classList.remove("ytdl-yt-clip-handle-active");
    try {
      clipDragState.handleEl.releasePointerCapture(clipDragState.pointerId);
    } catch {}
    clipDragState = null;
    lastClipDragAt = Date.now();
  }

  window.addEventListener("pointermove", (event) => {
    if (!clipDragState) return;
    if (event.pointerId != null && clipDragState.pointerId !== event.pointerId) return;
    updateClipFromPointer(event.clientX);
  });
  window.addEventListener("pointerup", finishClipDrag);
  window.addEventListener("pointercancel", finishClipDrag);

  function syncProgressClipBar() {
    const player = document.querySelector("#movie_player");
    const existingOverlays = document.querySelectorAll(".ytdl-yt-clip-overlay");
    const duration = getVideoDuration();
    const shouldShow =
      Boolean(state.clip.enabled) &&
      isWatchPage() &&
      !document.querySelector("ytd-miniplayer[active]") &&
      Boolean(player && !player.classList.contains("ad-showing")) &&
      Boolean(duration && duration > 0);

    if (!shouldShow) {
      existingOverlays.forEach((node) => node.remove());
      return;
    }

    const progressBar = player.querySelector(".ytp-progress-bar");
    if (!progressBar) return;

    const overlay = ensureProgressClipOverlay(progressBar);
    const rangeEl = overlay.querySelector(".ytdl-yt-clip-range");
    const startHandle = overlay.querySelector('.ytdl-yt-clip-handle[data-handle="start"]');
    const endHandle = overlay.querySelector('.ytdl-yt-clip-handle[data-handle="end"]');

    const startParsed = parseTimestamp(state.clip.start);
    const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
    const validation = validateClipState();

    const rawStart = startParsed.empty ? 0 : startParsed.error ? 0 : startParsed.seconds;
    const rawEnd =
      endParsed.empty || endParsed.inf ? duration : endParsed.error ? duration : endParsed.seconds;

    const clampedStart = Math.max(0, Math.min(duration, rawStart));
    const clampedEnd = Math.max(0, Math.min(duration, rawEnd));

    const startPct = (clampedStart / duration) * 100;
    const endPct = (clampedEnd / duration) * 100;

    rangeEl.style.left = `${Math.min(startPct, endPct)}%`;
    rangeEl.style.width = `${Math.abs(endPct - startPct)}%`;

    startHandle.style.left = `${startPct}%`;
    startHandle.querySelector(".ytdl-yt-clip-tip").textContent = formatInputTimestamp(
      clampedStart,
      duration
    );

    endHandle.style.left = `${endPct}%`;
    endHandle.querySelector(".ytdl-yt-clip-tip").textContent = formatInputTimestamp(
      clampedEnd,
      duration
    );

    overlay.classList.toggle("ytdl-yt-clip-invalid", !validation.valid);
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
      guide.addEventListener("click", () => send({ type: "YTDL_OPEN_SETUP" }));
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

    const needsMerge = !isAudio && format.kind === "video";
    row.dataset.needsMerge = needsMerge ? "1" : "0";
    if (needsMerge && state.formats && state.formats.ffmpeg === false) {
      row.disabled = true;
      row.title = "ffmpeg is required to merge this video with audio";
    }

    const quality = document.createElement("span");
    quality.className = `ytdl-q${isAudio ? " ytdl-q-audio" : ""}`;
    quality.textContent = isAudio
      ? audioLabel(format)
      : format.height
        ? `${format.height}p`
        : format.formatNote || "Video";

    const meta = document.createElement("span");
    meta.className = "ytdl-meta";

    const chips = document.createElement("span");
    chips.className = "ytdl-chips";

    const addChip = (text, extraClass) => {
      const chip = document.createElement("span");
      chip.className = `ytdl-chip${extraClass ? ` ${extraClass}` : ""}`;
      chip.textContent = text;
      chips.appendChild(chip);
    };

    const resBadge = resolutionBadge(format);
    if (resBadge) addChip(resBadge.label, resBadge.cls);
    addChip(String(format.ext || "").toUpperCase());
    addChip(codecLabel(format));
    if (!isAudio && format.fps && format.fps > 30) addChip(`${format.fps} FPS`);
    if (!isAudio && format.dynamicRange && /HDR|HLG|PQ/i.test(format.dynamicRange)) addChip("HDR");
    if (!isAudio && format.kind === "av") addChip("WITH AUDIO", "ytdl-chip-accent");

    const sub = document.createElement("span");
    sub.className = "ytdl-sub";
    const approx = format.kind === "video" || format.filesizeEstimated ? "~" : "";
    if (isAudio) {
      sub.textContent = `${format.formatNote || "Audio"} · ${approx}${fmtSize(format.filesize)}`;
    } else {
      const dimensions = format.width && format.height ? `${format.width}×${format.height} · ` : "";
      const merge = format.kind === "video" ? " · audio merged" : "";
      sub.textContent = `${dimensions}${approx}${fmtSize(format.filesize)}${merge}`;
    }

    meta.appendChild(chips);
    meta.appendChild(sub);

    const action = document.createElement("span");
    action.className = "ytdl-select-dot";
    action.setAttribute("aria-hidden", "true");
    action.innerHTML = ICON_CHECK;

    row.appendChild(quality);
    row.appendChild(meta);
    row.appendChild(action);
    row.addEventListener("click", () => {
      state.selectedFormatId = format.id;
      state.manualSelection = true;
      syncSelectionUI(false);
    });
    row.addEventListener("dblclick", () => startDownload(format));
    return row;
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
    if (needsPremiereTranscode(format) && state.formats && state.formats.ffmpeg === false) {
      showToast("ffmpeg is required to transcode to H.264", true);
      return;
    }

    const clipValidation = validateClipState();
    if (clipValidation.active && !clipValidation.valid) {
      showToast(clipValidation.error || "Fix clip timestamps before downloading", true);
      return;
    }

    const baseLabel =
      format.kind === "audio"
        ? `${audioLabel(format)} audio`
        : `${format.height ? `${format.height}p` : "Video"}${format.fps && format.fps > 30 ? format.fps : ""}`;
    const label = clipValidation.active ? `${baseLabel} · clip` : baseLabel;

    const job = {
      active: true,
      id: null,
      downloadId: null,
      label,
      isClip: clipValidation.active,
      percent: 0,
      state: "starting",
      speed: "",
      eta: "",
      stageLabel: "",
      filename: "",
      filePath: ""
    };
    state.job = job;
    updateButtonBusy();
    renderFooter();

    const payload = {
      type: "YTDL_START",
      url: `https://www.youtube.com/watch?v=${state.videoId}`,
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
      const duration = getVideoDuration();
      if (duration) payload.duration = duration;
    }

    const response = await send(payload);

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
      send({ type: "YTDL_CANCEL", jobId });
    }
  }

  function markSaved() {
    if (!state.job) return;
    const savedJob = state.job;
    savedJob.active = false;
    savedJob.state = "saved";
    savedJob.percent = 100;
    updateButtonBusy();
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
    updateButtonBusy();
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
    updateButtonBusy();
    renderFooter();
    if (jobId) {
      await send({ type: "YTDL_CANCEL", jobId });
    }
    if (state.job === job) markCancelled();
  }

  function failJob(error) {
    if (state.job) {
      state.job.active = false;
      state.job.state = "error";
      state.job.error = errorText(error);
    }
    updateButtonBusy();
    renderFooter();
    showToast(errorText(error), true);
  }

  function renderFooter() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const foot = panel.querySelector(".ytdl-foot");
    const label = panel.querySelector(".ytdl-progress-label");
    const pct = panel.querySelector(".ytdl-progress-pct");
    const fill = panel.querySelector(".ytdl-progress-fill");
    const cancel = panel.querySelector(".ytdl-cancel");
    const openFolder = panel.querySelector(".ytdl-open-folder");

    if (!state.job) {
      foot.hidden = true;
      return;
    }

    foot.hidden = false;
    const job = state.job;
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
    fill.style.width = `${percent}%`;
    fill.classList.toggle("ytdl-indeterminate", indeterminate);
  }

  function showToast(message, isError) {
    const player = document.querySelector("#movie_player");
    if (!player) return;
    const existing = player.querySelector(".ytdl-toast");
    if (existing) existing.remove();
    const toast = document.createElement("div");
    toast.className = `ytdl-toast${isError ? " ytdl-toast-error" : ""}`;
    toast.innerHTML = `${isError ? ICON_ALERT : ICON_CHECK}<span></span>`;
    toast.querySelector("span").textContent = message;
    player.appendChild(toast);
    setTimeout(() => toast.remove(), 3800);
  }

  function onNavigate() {
    const videoId = currentVideoId();
    if (videoId === state.videoId) {
      ensureButton();
      scheduleWarmFormats();
      return;
    }
    closePanel();
    state.videoId = videoId;
    state.formats = null;
    state.error = null;
    state.errorCode = null;
    state.loading = false;
    state.activeTab = "video";
    state.selectedFormatId = null;
    state.manualSelection = false;
    state.loadToken += 1;
    resetClipState();
    syncProgressClipBar();
    updateButtonBusy();
    const stalePanel = document.querySelector(".ytdl-panel");
    if (stalePanel) stalePanel.remove();
    state.panel = null;
    setTimeout(ensureButton, 250);
    setTimeout(ensureButton, 1200);
    scheduleWarmFormats();
  }

  document.addEventListener("yt-navigate-finish", onNavigate);
  document.addEventListener("yt-page-data-updated", onNavigate);
  document.addEventListener("fullscreenchange", () => ensureButton());

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && state.open) closePanel();
    },
    true
  );

  document.addEventListener(
    "click",
    (event) => {
      if (!state.open) return;
      if (Date.now() - lastClipDragAt < 200) return;
      const panel = state.panel || document.querySelector(".ytdl-panel");
      if (!panel) return;
      if (
        panel.contains(event.target) ||
        (event.target.closest &&
          (event.target.closest(".ytdl-button") || event.target.closest(".ytdl-yt-clip-overlay")))
      ) {
        return;
      }
      closePanel();
    },
    true
  );

  loadPremiereSetting();
  setInterval(ensureButton, 1000);
  ensureButton();
  scheduleWarmFormats();
})();
