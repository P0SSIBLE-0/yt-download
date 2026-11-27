(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});

  const PREMIERE_STORAGE_KEY = "ytdlPremiereReady";
  const FORMATS_TTL = 5 * 60 * 1000;

  YTDL.icons = {
    DOWNLOAD:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/></svg>',
    CLOSE:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
    CHECK:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
    ALERT:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 1 21h22L12 2zm1 15h-2v-2h2v2zm0-4h-2V8h2v5z"/></svg>',
    CLOUD_OFF:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.35 10.04A7.49 7.49 0 0 0 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46A5.5 5.5 0 0 1 17.5 10H19a3.5 3.5 0 0 1 1.96 6.39l1.42 1.42A5.49 5.49 0 0 0 19.35 10zM3.27 2.5 2 3.77l2.1 2.1A5.5 5.5 0 0 0 6.5 17H17l1.73 1.73 1.27-1.27L3.27 2.5zM6.5 15a3.5 3.5 0 0 1-.35-6.98l6.4 6.4V15H6.5z"/></svg>',
    CROSSHAIR:
      '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="5"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>'
  };

  YTDL.state = {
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

  const state = YTDL.state;
  const formatsCache = new Map();
  YTDL.formatRequests = new Map();
  let premiereLoadPromise = null;

  YTDL.ensureFonts = function ensureFonts() {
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
  };

  YTDL.loadPremiereSetting = function loadPremiereSetting() {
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
  };

  YTDL.savePremiereSetting = function savePremiereSetting(enabled) {
    state.premiereReady = Boolean(enabled);
    state.premiereLoaded = true;
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [PREMIERE_STORAGE_KEY]: state.premiereReady });
      }
    } catch {}
  };

  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes[PREMIERE_STORAGE_KEY]) return;
        const nextVal = Boolean(changes[PREMIERE_STORAGE_KEY].newValue);
        if (nextVal === state.premiereReady) return;
        state.premiereReady = nextVal;
        state.premiereLoaded = true;
        if (state.open && typeof YTDL.render === "function") {
          YTDL.render();
        }
      });
    }
  } catch {}

  YTDL.cachedFormats = function cachedFormats(videoId) {
    const entry = formatsCache.get(videoId);
    if (!entry) return null;
    if (Date.now() - entry.at > FORMATS_TTL) {
      formatsCache.delete(videoId);
      return null;
    }
    return entry.data;
  };

  YTDL.setCachedFormats = function setCachedFormats(videoId, data) {
    if (formatsCache.size >= 30) {
      formatsCache.delete(formatsCache.keys().next().value);
    }
    formatsCache.set(videoId, { data, at: Date.now() });
  };

  YTDL.shortsVideoId = function shortsVideoId() {
    const match = String(location.pathname || "").match(/^\/shorts\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : "";
  };

  YTDL.isShortsPage = function isShortsPage() {
    return Boolean(YTDL.shortsVideoId());
  };

  YTDL.currentVideoId = function currentVideoId() {
    try {
      const shortsId = YTDL.shortsVideoId();
      if (shortsId) return shortsId;
      return new URL(location.href).searchParams.get("v") || "";
    } catch {
      return "";
    }
  };

  YTDL.isWatchPage = function isWatchPage() {
    return location.pathname === "/watch" && Boolean(YTDL.currentVideoId());
  };

  YTDL.isVideoPage = function isVideoPage() {
    return (location.pathname === "/watch" || YTDL.isShortsPage()) && Boolean(YTDL.currentVideoId());
  };

  YTDL.videoUrlFor = function videoUrlFor(videoId) {
    return YTDL.isShortsPage()
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`;
  };

  YTDL.getActiveReel = function getActiveReel() {
    const active = document.querySelector("ytd-reel-video-renderer[is-active]");
    if (active) return active;
    const reels = document.querySelectorAll("ytd-reel-video-renderer");
    for (const reel of reels) {
      const rect = reel.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > 0 && rect.top < (window.innerHeight || 900)) {
        return reel;
      }
    }
    return reels[0] || null;
  };

  YTDL.getShortsActionsBar = function getShortsActionsBar() {
    const activeReel = YTDL.getActiveReel();
    const scope = activeReel || document;
    return (
      scope.querySelector("reel-action-bar-view-model") ||
      scope.querySelector("#actions") ||
      scope.querySelector("#button-bar") ||
      null
    );
  };

  YTDL.getActiveVideoElement = function getActiveVideoElement() {
    if (YTDL.isShortsPage()) {
      const activeReel = YTDL.getActiveReel();
      if (activeReel) {
        const reelVideo = activeReel.querySelector("video.html5-main-video, video");
        if (reelVideo) return reelVideo;
      }
      return document.querySelector("#shorts-player video, video.html5-main-video");
    }
    return document.querySelector("#movie_player video.html5-main-video, video.html5-main-video");
  };

  YTDL.getVideoDuration = function getVideoDuration() {
    const video = YTDL.getActiveVideoElement();
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      return video.duration;
    }
    const metaDuration = state.formats && Number(state.formats.duration);
    if (Number.isFinite(metaDuration) && metaDuration > 0) {
      return metaDuration;
    }
    return null;
  };

  YTDL.resetClipState = function resetClipState() {
    if (typeof YTDL.finishClipDrag === "function") {
      YTDL.finishClipDrag();
    }
    state.clip.enabled = false;
    state.clip.start = "";
    state.clip.end = "";
    state.clip.exactCuts = true;
  };

  YTDL.resetVideoState = function resetVideoState(videoId) {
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
    YTDL.resetClipState();
  };
})();
