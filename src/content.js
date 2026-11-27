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
  const ICON_CROSSHAIR =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="5"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>';

  const PREMIERE_STORAGE_KEY = "ytdlPremiereReady";

  function ensureFonts() {
    if (document.getElementById("ytdl-fonts-style")) return;
    try {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.getURL) return;
      const sansUrl = chrome.runtime.getURL("fonts/Geist-Variable.woff2");
      const monoUrl = chrome.runtime.getURL("fonts/GeistMono-Variable.woff2");
      const style = document.createElement("style");
      style.id = "ytdl-fonts-style";
      style.textContent = `
@font-face {
  font-family: "Geist Sans";
  src: url("${sansUrl}") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: "Geist Mono";
  src: url("${monoUrl}") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}`;
      (document.head || document.documentElement).appendChild(style);
    } catch {}
  }

  const state = {
    videoId: null,
    panel: null,
    open: false,
    formats: null,
    activeTab: "video",
    showAllFormats: false,
    selectedSubKey: null,
    premiereReady: false,
    premiereLoaded: false,
    loading: false,
    error: null,
    errorCode: null,
    job: null,
    loadToken: 0,
    animateTabSlide: false,
    animateCodecSlide: false,
    animateTabBody: false,
    staggerNextRows: false,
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

  const motionApi = (typeof window !== "undefined" && window.__ytdlMotion) || {};
  const motionAnimate = typeof motionApi.animate === "function" ? motionApi.animate : null;
  const motionSpring = typeof motionApi.spring === "function" ? motionApi.spring : undefined;
  const reducedMotionQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;

  function prefersReducedMotion() {
    return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  }

  const activeAnims = new Map();
  const elAnims = new WeakMap();
  const pressedElements = new Set();

  function cancelHandle(anim) {
    if (!anim) return;
    try {
      if (typeof anim.stop === "function") anim.stop();
      else if (typeof anim.cancel === "function") anim.cancel();
    } catch {}
  }

  function stopAnim(key) {
    const prev = activeAnims.get(key);
    if (!prev) return;
    activeAnims.delete(key);
    cancelHandle(prev);
  }

  function applyInstantStyles(el, keyframes) {
    for (const [prop, val] of Object.entries(keyframes)) {
      const finalVal = Array.isArray(val) ? val[val.length - 1] : val;
      if (finalVal !== undefined && finalVal !== null) {
        el.style[prop] = String(finalVal);
      }
    }
  }

  function runMotion(key, el, keyframes, options) {
    stopAnim(key);
    if (!el) return null;
    if (!motionAnimate || prefersReducedMotion()) {
      applyInstantStyles(el, keyframes);
      return null;
    }
    const anim = motionAnimate(el, keyframes, options);
    activeAnims.set(key, anim);
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (activeAnims.get(key) === anim) activeAnims.delete(key);
        })
        .catch(() => {});
    }
    return anim;
  }

  function runElMotion(el, keyframes, options) {
    if (!el) return null;
    const prev = elAnims.get(el);
    if (prev) {
      elAnims.delete(el);
      cancelHandle(prev);
    }
    if (!motionAnimate || prefersReducedMotion()) {
      applyInstantStyles(el, keyframes);
      return null;
    }
    const anim = motionAnimate(el, keyframes, options);
    elAnims.set(el, anim);
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (elAnims.get(el) === anim) elAnims.delete(el);
        })
        .catch(() => {});
    }
    return anim;
  }

  function pressDown(el) {
    if (!el || el.disabled) return;
    pressedElements.add(el);
    runElMotion(el, { transform: "scale(0.95)" }, { duration: 0.08, ease: "easeOut" });
  }

  function releasePressedElement(el) {
    if (!el || !pressedElements.has(el)) return;
    pressedElements.delete(el);
    runElMotion(
      el,
      { transform: "scale(1)" },
      motionSpring ? { type: motionSpring, duration: 0.2, bounce: 0.2 } : { duration: 0.14 }
    );
  }

  function releaseAllPressed() {
    if (!pressedElements.size) return;
    for (const el of Array.from(pressedElements)) {
      releasePressedElement(el);
    }
  }

  function getPressTarget(node) {
    if (!node || !node.closest) return null;
    const direct = node.closest(
      ".ytdl-tab, .ytdl-codec-opt, .ytdl-row-dl-btn, .ytdl-btn, .ytdl-cancel, .ytdl-open-folder, .ytdl-close, .ytdl-shorts-btn"
    );
    if (direct && !direct.disabled) return direct;
    const row = node.closest(".ytdl-row:not(.ytdl-row-asset)");
    if (row && !row.disabled) return row.querySelector(".ytdl-row-dl");
    return null;
  }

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
        if (state.open) {
          render();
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
      url: videoUrlFor(videoId)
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
    if (!isVideoPage()) return;
    const videoId = currentVideoId();
    if (!videoId || cachedFormats(videoId) || formatRequests.has(videoId)) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (isVideoPage() && currentVideoId() === videoId && !cachedFormats(videoId)) {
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

  function shortsVideoId() {
    const match = String(location.pathname || "").match(/^\/shorts\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : "";
  }

  function isShortsPage() {
    return Boolean(shortsVideoId());
  }

  function currentVideoId() {
    try {
      const shortsId = shortsVideoId();
      if (shortsId) return shortsId;
      return new URL(location.href).searchParams.get("v") || "";
    } catch {
      return "";
    }
  }

  function isWatchPage() {
    return location.pathname === "/watch" && Boolean(currentVideoId());
  }

  function isVideoPage() {
    return (location.pathname === "/watch" || isShortsPage()) && Boolean(currentVideoId());
  }

  function videoUrlFor(videoId) {
    return isShortsPage()
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`;
  }

  function getActiveReel() {
    return (
      document.querySelector("ytd-reel-video-renderer[is-active]") ||
      document.querySelector("ytd-reel-video-renderer")
    );
  }

  function getActiveVideoElement() {
    if (isShortsPage()) {
      const activeReel = getActiveReel();
      if (activeReel) {
        const reelVideo = activeReel.querySelector("video.html5-main-video, video");
        if (reelVideo) return reelVideo;
      }
      return document.querySelector("#shorts-player video, video.html5-main-video");
    }
    return document.querySelector("#movie_player video.html5-main-video, video.html5-main-video");
  }

  function resetClipState() {
    if (clipDragState) finishClipDrag();
    state.clip.enabled = false;
    state.clip.start = "";
    state.clip.end = "";
    state.clip.exactCuts = true;
  }

  function getVideoDuration() {
    const video = getActiveVideoElement();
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
    let clipDuration = null;
    if (endSec !== null) {
      clipDuration = Math.max(0, endSec - startSec);
      badgeText = formatDurationBadge(clipDuration);
    } else if (duration !== null) {
      clipDuration = Math.max(0, duration - startSec);
      badgeText = formatDurationBadge(clipDuration);
    } else {
      badgeText = startSec === 0 ? "Full" : "To end";
    }

    return {
      active: true,
      valid: true,
      error: null,
      errorField: null,
      badgeText,
      clipDuration,
      videoDuration: duration,
      clip: {
        start: formatHMS(startSec),
        end: endSec === null ? "inf" : formatHMS(endSec),
        exactCuts: Boolean(state.clip.exactCuts)
      }
    };
  }

  function formatRowBytes(format, clipValidation) {
    const rawBytes = Number(format && format.filesize);
    if (!rawBytes || rawBytes <= 0) return { bytes: null, scaled: false };
    if (
      state.clip.enabled &&
      clipValidation &&
      clipValidation.valid &&
      clipValidation.videoDuration > 0 &&
      Number.isFinite(clipValidation.clipDuration)
    ) {
      const ratio = Math.max(0, Math.min(1, clipValidation.clipDuration / clipValidation.videoDuration));
      const minFloorBytes = 0.1 * 1024 * 1024;
      const scaledBytes = Math.max(minFloorBytes, rawBytes * ratio);
      return { bytes: scaledBytes, scaled: true };
    }
    return { bytes: rawBytes, scaled: false };
  }

  function formatRowSubtext(format, clipValidation) {
    const isAudio = format.kind === "audio";
    const { bytes, scaled } = formatRowBytes(format, clipValidation);
    const approx = format.kind === "video" || format.filesizeEstimated || scaled ? "~" : "";
    const sizeText = bytes ? `${approx}${fmtSize(bytes)}` : fmtSize(null);
    const parts = [];

    if (!isAudio && needsPremiereTranscode(format)) {
      parts.push(`${codecLabel(format)} → H.264`, sizeText);
    } else {
      parts.push(codecLabel(format), String(format.ext || "").toUpperCase(), sizeText);
    }

    if (state.showAllFormats && !isAudio && format.kind === "av") {
      parts.push("with audio");
    } else if (state.showAllFormats && !isDirectProtocol(format)) {
      parts.push("HLS");
    }

    return parts.filter(Boolean).join(" · ");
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

  function resolutionTier(format) {
    if (!format || format.kind === "audio") return { tierHeight: 0, label: "Audio" };
    const w = Number(format.width) || 0;
    const h = Number(format.height) || 0;
    const shortEdge = w && h ? Math.min(w, h) : h;
    const longEdge = w && h ? Math.max(w, h) : w;
    if (shortEdge >= 4320 || longEdge >= 7680) return { tierHeight: 4320, label: "8K" };
    if (shortEdge >= 2160 || longEdge >= 3840) return { tierHeight: 2160, label: "4K" };
    if (shortEdge >= 1440 || longEdge >= 2560) return { tierHeight: 1440, label: "1440p" };
    if (shortEdge >= 1080 || longEdge >= 1920) return { tierHeight: 1080, label: "1080p" };
    if (shortEdge >= 720 || longEdge >= 1280) return { tierHeight: 720, label: "720p" };
    if (shortEdge >= 480 || longEdge >= 854) return { tierHeight: 480, label: "480p" };
    if (shortEdge >= 360 || longEdge >= 640) return { tierHeight: 360, label: "360p" };
    if (shortEdge >= 240 || longEdge >= 426) return { tierHeight: 240, label: "240p" };
    if (shortEdge >= 144 || longEdge >= 256) return { tierHeight: 144, label: "144p" };
    if (shortEdge > 0) return { tierHeight: shortEdge, label: `${shortEdge}p` };
    return { tierHeight: 0, label: format.formatNote || "Video" };
  }

  function isH264Format(format) {
    if (!format || format.kind === "audio") return false;
    return /^(?:avc1|avc|h264)\b/i.test(String(format.vcodec || "").trim());
  }

  function isModernVideoCodec(format) {
    if (!format || format.kind === "audio") return false;
    return /^(?:vp9|vp09|av01)\b/i.test(String(format.vcodec || "").trim());
  }

  function isDirectProtocol(format) {
    return !/m3u8|hls/i.test(String((format && format.protocol) || ""));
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

  function videoScoreTuple(format, premiereReady, ffmpegMissing) {
    const usable = ffmpegMissing ? (format.kind === "av" ? 1 : 0) : 1;
    const codecRank = premiereReady
      ? isH264Format(format)
        ? 1
        : 0
      : isModernVideoCodec(format)
        ? 1
        : 0;
    const containerRank =
      premiereReady && isH264Format(format) ? (String(format.ext).toLowerCase() === "mp4" ? 1 : 0) : 0;
    const directRank = isDirectProtocol(format) ? 1 : 0;
    const tbr = Number(format.tbr) || 0;
    const size = Number(format.filesize) || 0;
    const avTie = format.kind === "av" ? 1 : 0;
    return [usable, codecRank, containerRank, directRank, tbr, size, avTie];
  }

  function isBetterVideoCandidate(candidate, currentBest, premiereReady, ffmpegMissing) {
    const a = videoScoreTuple(candidate, premiereReady, ffmpegMissing);
    const b = videoScoreTuple(currentBest, premiereReady, ffmpegMissing);
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  }

  function isBetterAudioCandidate(candidate, currentBest) {
    const aDirect = isDirectProtocol(candidate) ? 1 : 0;
    const bDirect = isDirectProtocol(currentBest) ? 1 : 0;
    if (aDirect !== bDirect) return aDirect > bDirect;
    const aRate = Number(candidate.abr || candidate.tbr) || 0;
    const bRate = Number(currentBest.abr || currentBest.tbr) || 0;
    if (aRate !== bRate) return aRate > bRate;
    return (Number(candidate.filesize) || 0) > (Number(currentBest.filesize) || 0);
  }

  function getTabFormats(rawOnly = false) {
    if (!state.formats) return [];
    const all = state.formats.formats || [];
    const list = all.filter((format) =>
      state.activeTab === "audio" ? format.kind === "audio" : format.kind !== "audio"
    );
    const ffmpegMissing = Boolean(state.formats && state.formats.ffmpeg === false);

    if (state.activeTab === "audio") {
      if (rawOnly) {
        return [...list].sort(
          (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0) || (isDirectProtocol(b) ? 1 : 0) - (isDirectProtocol(a) ? 1 : 0)
        );
      }
      const groups = new Map();
      for (const format of list) {
        const kbps = Math.round(format.abr || format.tbr || 0);
        const noteTag = String(format.formatNote || "")
          .replace(/,?\s*(?:low|medium|high|ultralow)\b/gi, "")
          .trim();
        const key = `${codecLabel(format)}:${kbps}:${noteTag}`;
        const existing = groups.get(key);
        if (!existing || isBetterAudioCandidate(format, existing)) {
          groups.set(key, format);
        }
      }
      return Array.from(groups.values()).sort(
        (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)
      );
    }

    if (rawOnly) {
      return [...list].sort(
        (a, b) =>
          resolutionTier(b).tierHeight - resolutionTier(a).tierHeight ||
          (b.fps || 0) - (a.fps || 0) ||
          (b.kind === "av" ? 1 : 0) - (a.kind === "av" ? 1 : 0) ||
          (b.tbr || 0) - (a.tbr || 0)
      );
    }

    const groups = new Map();
    for (const format of list) {
      const tier = resolutionTier(format);
      const fpsVal = Number(format.fps) || 0;
      const fpsBucket = fpsVal > 30 ? Math.round(fpsVal) : 0;
      const key = `${tier.tierHeight}:${fpsBucket}`;
      const existing = groups.get(key);
      if (!existing || isBetterVideoCandidate(format, existing, state.premiereReady, ffmpegMissing)) {
        groups.set(key, format);
      }
    }

    return Array.from(groups.values()).sort((a, b) => {
      const tierDiff = resolutionTier(b).tierHeight - resolutionTier(a).tierHeight;
      if (tierDiff !== 0) return tierDiff;
      const aFps = Number(a.fps) > 30 ? Math.round(a.fps) : 0;
      const bFps = Number(b.fps) > 30 ? Math.round(b.fps) : 0;
      return bFps - aFps;
    });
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

  function ensureShortsButton() {
    document.querySelectorAll(".ytdl-yt-clip-overlay").forEach((node) => node.remove());
    const activeReel = getActiveReel();
    if (!activeReel) return;
    const actionsBar = activeReel.querySelector("#actions");
    if (!actionsBar) return;

    if (!actionsBar.querySelector(".ytdl-shorts-action")) {
      const wrap = document.createElement("div");
      wrap.className = "ytdl-shorts-action";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ytdl-shorts-btn";
      btn.title = "Download";
      btn.setAttribute("aria-label", "Download");
      btn.innerHTML = ICON_DOWNLOAD;
      btn.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        pressDown(btn);
      });
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        togglePanel();
      });

      const label = document.createElement("span");
      label.className = "ytdl-shorts-label";
      label.textContent = "Download";

      wrap.appendChild(btn);
      wrap.appendChild(label);
      actionsBar.appendChild(wrap);
    }

    updateButtonBusy();
  }

  function ensureButton() {
    if (state.panel && !state.panel.isConnected) {
      state.panel = null;
      state.open = false;
    }
    if (!isVideoPage()) {
      document
        .querySelectorAll(".ytdl-button, .ytdl-shorts-action, .ytdl-yt-clip-overlay")
        .forEach((node) => node.remove());
      return;
    }
    if (document.querySelector("ytd-miniplayer[active]")) {
      document
        .querySelectorAll(".ytdl-button, .ytdl-shorts-action, .ytdl-yt-clip-overlay")
        .forEach((node) => node.remove());
      if (state.open) closePanel();
      return;
    }
    const activeId = currentVideoId();
    if (activeId && state.videoId !== activeId) {
      onNavigate();
      return;
    }

    if (isShortsPage()) {
      ensureShortsButton();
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
    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      pressDown(button);
    });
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
    const busy = Boolean(state.loading || (state.job && state.job.active));
    document.querySelectorAll(".ytdl-button, .ytdl-shorts-btn").forEach((button) => {
      button.classList.toggle("ytdl-busy", busy);
    });
  }

  function updatePanelPosition() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;

    if (isShortsPage()) {
      panel.classList.add("ytdl-panel-shorts");
      const activeReel = getActiveReel();
      const actionsBar = activeReel && activeReel.querySelector("#actions");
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
    const shortsMode = isShortsPage();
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
      pressDown(getPressTarget(event.target));
    });
    panel.addEventListener("pointerup", (event) => {
      releasePressedElement(getPressTarget(event.target));
    });
    panel.addEventListener("pointerout", (event) => {
      const target = getPressTarget(event.target);
      if (target && (!event.relatedTarget || !target.contains(event.relatedTarget))) {
        releasePressedElement(target);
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
        savePremiereSetting(nextPremiere);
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
        const video = getActiveVideoElement();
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

    const body = panel.querySelector(".ytdl-body");
    body.addEventListener("scroll", updateBodyScrollFade, { passive: true });

    panel.querySelector(".ytdl-cancel").addEventListener("click", cancelJob);
    panel.querySelector(".ytdl-open-folder").addEventListener("click", () => {
      const filePath = state.job && state.job.filePath ? state.job.filePath : "";
      const downloadId = state.job && typeof state.job.downloadId === "number" ? state.job.downloadId : null;
      send({ type: "YTDL_OPEN_FOLDER", filePath, downloadId });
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
    }
    state.panel = panel;
    return panel;
  }

  function syncPillIndicator(container, activeBtn, animKey, shouldAnimate) {
    if (!container || !activeBtn) return;
    const indicator = container.querySelector(".ytdl-pill-indicator");
    if (!indicator) return;
    const x = activeBtn.offsetLeft;
    const w = activeBtn.offsetWidth;
    if (w <= 0) return;

    const alreadyPositioned = indicator.dataset.positioned === "1";
    indicator.dataset.positioned = "1";

    if (!shouldAnimate || !alreadyPositioned) {
      stopAnim(animKey);
      indicator.style.transform = `translateX(${x}px)`;
      indicator.style.width = `${w}px`;
      return;
    }

    runMotion(
      animKey,
      indicator,
      {
        transform: `translateX(${x}px)`,
        width: `${w}px`
      },
      motionSpring ? { type: motionSpring, duration: 0.26, bounce: 0.1 } : { duration: 0.2 }
    );
  }

  async function togglePanel() {
    const activeId = currentVideoId();
    if (state.open && activeId && state.videoId === activeId) {
      closePanel();
      return;
    }
    if (activeId && state.videoId && state.videoId !== activeId) {
      onNavigate();
    }
    const panel = ensurePanel();
    if (!panel) return;
    stopAnim("panel");
    state.open = true;
    panel.hidden = false;
    updatePanelPosition();

    runMotion(
      "panel",
      panel,
      {
        opacity: [0, 1],
        transform: ["translateY(8px) scale(0.97)", "translateY(0px) scale(1)"]
      },
      motionSpring ? { type: motionSpring, duration: 0.24, bounce: 0.12 } : { duration: 0.2 }
    );

    await loadPremiereSetting();
    if (!state.open) return;
    if (!state.formats || state.videoId !== currentVideoId()) {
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
    stopAnim("panel-height");
    panel.style.height = "";
    delete panel.dataset.hasRendered;

    if (!motionAnimate || prefersReducedMotion()) {
      stopAnim("panel");
      panel.hidden = true;
      panel.style.opacity = "";
      panel.style.transform = "";
      return;
    }

    const anim = runMotion(
      "panel",
      panel,
      {
        opacity: [1, 0],
        transform: ["translateY(0px) scale(1)", "translateY(6px) scale(0.98)"]
      },
      { duration: 0.14, ease: "easeOut" }
    );
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (!state.open && (!activeAnims.has("panel") || activeAnims.get("panel") === anim)) {
            panel.hidden = true;
          }
        })
        .catch(() => {});
    } else {
      panel.hidden = true;
    }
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
      state.showAllFormats = false;
      state.staggerNextRows = true;
      updateButtonBusy();
      render();
      return;
    }

    state.loading = true;
    state.error = null;
    state.errorCode = null;
    state.formats = null;
    state.showAllFormats = false;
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
      state.showAllFormats = false;
      state.staggerNextRows = true;
    } else {
      state.error = errorText(response.error);
      state.errorCode = response.code || null;
    }
    render();
  }

  function render() {
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;

    const shouldAnimateHeight = Boolean(
      state.open &&
      !panel.hidden &&
      panel.dataset.hasRendered === "1" &&
      motionAnimate &&
      !prefersReducedMotion()
    );

    if (!shouldAnimateHeight) {
      stopAnim("panel-height");
      panel.style.height = "";
      renderContent(panel);
      if (state.open && !panel.hidden) {
        panel.dataset.hasRendered = "1";
      }
      return;
    }

    stopAnim("panel-height");
    const fromHeight = panel.offsetHeight;
    panel.style.height = "";
    renderContent(panel);
    const toHeight = panel.offsetHeight;

    if (fromHeight > 0 && toHeight > 0 && Math.abs(toHeight - fromHeight) > 2) {
      panel.style.height = `${fromHeight}px`;
      const anim = runMotion(
        "panel-height",
        panel,
        { height: [`${fromHeight}px`, `${toHeight}px`] },
        { duration: 0.22, ease: [0.2, 0, 0, 1] }
      );
      if (anim && anim.finished) {
        anim.finished
          .then(() => {
            if (!activeAnims.has("panel-height") || activeAnims.get("panel-height") === anim) {
              panel.style.height = "";
              updateBodyScrollFade();
            }
          })
          .catch(() => {});
      } else {
        panel.style.height = "";
      }
    }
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
    syncPillIndicator(tabsWrap, activeTabEl, "tab-indicator", animateTabSlide);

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
      const dedupedList = getTabFormats(false);
      const rawList = getTabFormats(true);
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
      runMotion(
        "tab-body",
        body.firstElementChild,
        { opacity: [0, 1], transform: ["translateY(4px)", "translateY(0px)"] },
        { duration: 0.16, ease: "easeOut" }
      );
    } else if (shouldStagger) {
      const rows = Array.from(body.querySelectorAll(".ytdl-row")).slice(0, 5);
      rows.forEach((row, index) => {
        runMotion(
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
    syncPillIndicator(wrap, activeCodecEl, "codec-indicator", animateCodec);
  }

  function syncRowsUI() {
    if (state.activeTab === "assets") return;
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    const list = getTabFormats(state.showAllFormats);
    const formatsById = new Map(list.map((f) => [f.id, f]));
    const clipValidation = validateClipState();

    panel.querySelectorAll(".ytdl-body .ytdl-row[data-format-id]").forEach((row) => {
      const format = formatsById.get(row.dataset.formatId);
      if (format) {
        const sub = row.querySelector(".ytdl-row-sub");
        if (sub) {
          const nextSub = formatRowSubtext(format, clipValidation);
          if (sub.textContent !== nextSub) sub.textContent = nextSub;
        }
      }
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
      if (isShortsPage()) {
        document.querySelectorAll(".ytdl-yt-clip-overlay").forEach((node) => node.remove());
      }
      return;
    }

    const duration = getVideoDuration();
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
      stopAnim("panel-height");
      panel.style.height = "";
    }

    const thumb = clipWrap.querySelector(".ytdl-clip-thumb");
    if (thumb) {
      const targetTransform = enabled ? "translateX(12px)" : "translateX(0px)";
      if (wasVisible && prevOpen !== enabled) {
        runMotion(
          "clip-thumb",
          thumb,
          { transform: targetTransform },
          motionSpring ? { type: motionSpring, duration: 0.22, bounce: 0.15 } : { duration: 0.15 }
        );
      } else {
        stopAnim("clip-thumb");
        thumb.style.transform = targetTransform;
      }
    }

    if (!wasVisible) {
      stopAnim("clip-drawer");
      controls.hidden = !enabled;
      controls.style.height = enabled ? "auto" : "0px";
      controls.style.opacity = enabled ? "1" : "0";
    } else if (prevOpen !== enabled) {
      if (enabled) {
        stopAnim("clip-drawer");
        controls.hidden = false;
        controls.style.height = "0px";
        const targetHeight = controls.scrollHeight;
        const anim = runMotion(
          "clip-drawer",
          controls,
          { height: ["0px", `${targetHeight}px`], opacity: [0, 1] },
          { duration: 0.22, ease: [0.2, 0, 0, 1] }
        );
        if (anim && anim.finished) {
          anim.finished
            .then(() => {
              if (state.clip.enabled && (!activeAnims.has("clip-drawer") || activeAnims.get("clip-drawer") === anim)) {
                controls.style.height = "auto";
                updateBodyScrollFade();
              }
            })
            .catch(() => {});
        } else {
          controls.style.height = "auto";
        }
      } else {
        const currentHeight = controls.offsetHeight;
        stopAnim("clip-drawer");
        if (currentHeight <= 0) {
          controls.hidden = true;
          controls.style.height = "0px";
          controls.style.opacity = "0";
        } else {
          controls.style.height = `${currentHeight}px`;
          const anim = runMotion(
            "clip-drawer",
            controls,
            { height: [`${currentHeight}px`, "0px"], opacity: [1, 0] },
            { duration: 0.18, ease: [0.2, 0, 0, 1] }
          );
          if (anim && anim.finished) {
            anim.finished
              .then(() => {
                if (!state.clip.enabled && (!activeAnims.has("clip-drawer") || activeAnims.get("clip-drawer") === anim)) {
                  controls.hidden = true;
                  controls.style.height = "0px";
                  updateBodyScrollFade();
                }
              })
              .catch(() => {});
          } else {
            controls.hidden = true;
            controls.style.height = "0px";
          }
        }
      }
    }
    exactCb.checked = Boolean(state.clip.exactCuts);

    if (startInput.value !== state.clip.start) startInput.value = state.clip.start;
    if (endInput.value !== state.clip.end) endInput.value = state.clip.end;

    startInput.placeholder = formatInputTimestamp(0, duration);
    endInput.placeholder = duration !== null ? formatInputTimestamp(duration, duration) : "End";

    const validation = validateClipState();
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

    syncProgressClipBar();
    syncRowsUI();
    requestAnimationFrame(updateBodyScrollFade);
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
  window.addEventListener("pointerup", (event) => {
    releaseAllPressed();
    finishClipDrag(event);
  });
  window.addEventListener("pointercancel", (event) => {
    releaseAllPressed();
    finishClipDrag(event);
  });

  function syncProgressClipBar() {
    const player = document.querySelector("#movie_player");
    const existingOverlays = document.querySelectorAll(".ytdl-yt-clip-overlay");
    const duration = getVideoDuration();
    const progressBar = player ? player.querySelector(".ytp-progress-bar") : null;
    const shouldShow =
      !isShortsPage() &&
      Boolean(progressBar) &&
      Boolean(state.clip.enabled) &&
      isWatchPage() &&
      !document.querySelector("ytd-miniplayer[active]") &&
      Boolean(player && !player.classList.contains("ad-showing")) &&
      Boolean(duration && duration > 0);

    if (!shouldShow) {
      existingOverlays.forEach((node) => node.remove());
      return;
    }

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

    const main = document.createElement("span");
    main.className = "ytdl-row-main";

    const head = document.createElement("span");
    head.className = "ytdl-row-head";

    const resLabel = document.createElement("span");
    resLabel.className = "ytdl-row-res";
    resLabel.textContent = isAudio ? audioLabel(format) : resolutionTier(format).label;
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
    sub.textContent = formatRowSubtext(format, validateClipState());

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

  function buildSubtitleOptions(formatsData) {
    const options = [];
    const manual = Array.isArray(formatsData && formatsData.subtitles) ? formatsData.subtitles : [];
    const auto = Array.isArray(formatsData && formatsData.automatic_captions)
      ? formatsData.automatic_captions
      : [];

    for (const item of manual) {
      if (!item || !item.code) continue;
      options.push({
        key: `manual:${item.code}`,
        code: item.code,
        auto: false,
        label: item.name && item.name !== item.code ? item.name : item.code
      });
    }
    for (const item of auto) {
      if (!item || !item.code) continue;
      const base = item.name && item.name !== item.code ? item.name : item.code;
      options.push({
        key: `auto:${item.code}`,
        code: item.code,
        auto: true,
        label: /\(auto/i.test(base) ? base : `${base} (Auto)`
      });
    }
    return options;
  }

  function pickDefaultSubtitleOption(options) {
    if (!options.length) return null;
    return (
      options.find((o) => !o.auto && /^en$/i.test(o.code)) ||
      options.find((o) => !o.auto && /^en(?:-|$)/i.test(o.code)) ||
      options.find((o) => o.auto && /^en(?:-orig)?$/i.test(o.code)) ||
      options.find((o) => o.auto && /^en(?:-|$)/i.test(o.code)) ||
      options[0]
    );
  }

  function renderAssetsTab(body) {
    const listEl = document.createElement("div");
    listEl.className = "ytdl-list";

    // Thumbnail row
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

    // Subtitles row
    const subOptions = buildSubtitleOptions(state.formats);
    const selectedOpt =
      subOptions.find((o) => o.key === state.selectedSubKey) ||
      pickDefaultSubtitleOption(subOptions);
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
        pickDefaultSubtitleOption(subOptions);
      if (!chosen) return;
      startAssetDownload({ assetType: "subtitles", lang: chosen.code, auto: chosen.auto });
    });

    subControls.appendChild(dlBtn);
    subRow.appendChild(subMain);
    subRow.appendChild(subControls);
    listEl.appendChild(subRow);

    body.appendChild(listEl);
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
    updateButtonBusy();
    renderFooter();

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

  async function startAssetDownload({ assetType, lang = "", auto = false }) {
    const label = assetType === "thumbnail" ? "Thumbnail (.jpg)" : `Subtitles (${lang}.srt)`;
    return launchDownloadJob(label, false, {
      type: "YTDL_DOWNLOAD_ASSET",
      url: videoUrlFor(state.videoId),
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
        : `${resolutionTier(format).label}${format.fps && format.fps > 30 ? ` ${Math.round(format.fps)}fps` : ""}`;
    const label = clipValidation.active ? `${baseLabel} · clip` : baseLabel;

    const payload = {
      type: "YTDL_START",
      url: videoUrlFor(state.videoId),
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

    return launchDownloadJob(label, clipValidation.active, payload);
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
    const footInner = panel.querySelector(".ytdl-foot-inner");
    const label = panel.querySelector(".ytdl-progress-label");
    const pct = panel.querySelector(".ytdl-progress-pct");
    const fill = panel.querySelector(".ytdl-progress-fill");
    const cancel = panel.querySelector(".ytdl-cancel");
    const openFolder = panel.querySelector(".ytdl-open-folder");

    if (!state.job) {
      foot.dataset.jobState = "";
      if (foot.hidden) return;
      stopAnim("panel-height");
      panel.style.height = "";
      const currentHeight = foot.offsetHeight;
      stopAnim("foot-drawer");
      if (currentHeight <= 0 || !motionAnimate || prefersReducedMotion()) {
        foot.hidden = true;
        foot.style.height = "";
        foot.style.opacity = "";
        return;
      }
      const anim = runMotion(
        "foot-drawer",
        foot,
        { height: [`${currentHeight}px`, "0px"], opacity: [1, 0] },
        { duration: 0.18, ease: [0.2, 0, 0, 1] }
      );
      if (anim && anim.finished) {
        anim.finished
          .then(() => {
            if (!state.job && (!activeAnims.has("foot-drawer") || activeAnims.get("foot-drawer") === anim)) {
              foot.hidden = true;
              foot.style.height = "";
              foot.style.opacity = "";
            }
          })
          .catch(() => {});
      } else {
        foot.hidden = true;
      }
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

    if (indeterminate) {
      stopAnim("progress-fill");
      fill.style.transform = "";
      fill.classList.add("ytdl-indeterminate");
    } else {
      fill.classList.remove("ytdl-indeterminate");
      const scale = Math.max(0, Math.min(1, percent / 100));
      runMotion(
        "progress-fill",
        fill,
        { transform: `scaleX(${scale})` },
        { duration: 0.16, ease: "easeOut" }
      );
    }

    if (wasHidden) {
      stopAnim("panel-height");
      panel.style.height = "";
      stopAnim("foot-drawer");
      foot.hidden = false;
      foot.style.height = "0px";
      const targetHeight = foot.scrollHeight;
      const anim = runMotion(
        "foot-drawer",
        foot,
        { height: ["0px", `${targetHeight}px`], opacity: [0, 1] },
        { duration: 0.2, ease: [0.2, 0, 0, 1] }
      );
      if (anim && anim.finished) {
        anim.finished
          .then(() => {
            if (state.job && (!activeAnims.has("foot-drawer") || activeAnims.get("foot-drawer") === anim)) {
              foot.style.height = "auto";
            }
          })
          .catch(() => {});
      } else {
        foot.style.height = "auto";
      }
    } else if (prevJobState !== "saved" && job.state === "saved" && footInner) {
      runMotion(
        "foot-content",
        footInner,
        { opacity: [0.35, 1], transform: ["translateY(2px)", "translateY(0px)"] },
        { duration: 0.18, ease: "easeOut" }
      );
    }
  }

  function showToast(message, isError) {
    const shortsMode = isShortsPage();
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

  function onNavigate() {
    const videoId = currentVideoId();
    if (videoId === state.videoId) {
      ensureButton();
      scheduleWarmFormats();
      return;
    }
    releaseAllPressed();
    for (const key of Array.from(activeAnims.keys())) {
      stopAnim(key);
    }
    closePanel();
    state.videoId = videoId;
    state.formats = null;
    state.error = null;
    state.errorCode = null;
    state.loading = false;
    state.activeTab = "video";
    state.showAllFormats = false;
    state.selectedSubKey = null;
    state.animateTabSlide = false;
    state.animateCodecSlide = false;
    state.animateTabBody = false;
    state.staggerNextRows = false;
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

  let shortsSyncQueued = false;
  function scheduleShortsSync() {
    if (shortsSyncQueued) return;
    shortsSyncQueued = true;
    queueMicrotask(() => {
      shortsSyncQueued = false;
      if (!isShortsPage()) return;
      onNavigate();
      setTimeout(() => {
        if (isShortsPage()) onNavigate();
      }, 80);
    });
  }

  if (typeof MutationObserver === "function" && document.body) {
    const shortsObserver = new MutationObserver((mutations) => {
      if (!isShortsPage()) return;
      for (const m of mutations) {
        if (m.type === "attributes" && m.target && m.target.tagName === "YTD-REEL-VIDEO-RENDERER") {
          scheduleShortsSync();
          return;
        }
        if (m.type === "childList") {
          for (const node of m.addedNodes) {
            if (
              node &&
              node.nodeType === 1 &&
              (node.tagName === "YTD-REEL-VIDEO-RENDERER" ||
                (node.querySelector && node.querySelector("ytd-reel-video-renderer[is-active], #actions")))
            ) {
              scheduleShortsSync();
              return;
            }
          }
        }
      }
    });
    shortsObserver.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["is-active"]
    });
  }

  document.addEventListener("yt-navigate-finish", onNavigate);
  document.addEventListener("yt-page-data-updated", onNavigate);
  window.addEventListener("popstate", onNavigate);
  document.addEventListener("fullscreenchange", () => {
    ensureButton();
    if (state.open) {
      updatePanelPosition();
      requestAnimationFrame(updateBodyScrollFade);
    }
  });
  window.addEventListener("resize", () => {
    if (state.open) {
      updatePanelPosition();
      requestAnimationFrame(updateBodyScrollFade);
    }
  });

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
          (event.target.closest(".ytdl-button") ||
            event.target.closest(".ytdl-shorts-btn") ||
            event.target.closest(".ytdl-yt-clip-overlay")))
      ) {
        return;
      }
      closePanel();
    },
    true
  );

  ensureFonts();
  loadPremiereSetting();
  setInterval(ensureButton, 1000);
  ensureButton();
  scheduleWarmFormats();
})();
