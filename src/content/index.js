(() => {
  "use strict";
  if (window.__ytdlLoaded) return;
  window.__ytdlLoaded = true;

  const YTDL = (window.__YTDL__ ||= {});
  const state = YTDL.state;

  let bgPort = null;
  let clientReqSeq = 0;
  let warmTimer = null;
  const pendingResponses = new Map();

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
        YTDL.renderFooter();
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
        YTDL.renderFooter();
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
        YTDL.markSaved();
        break;
      }

      case "cancelled":
        YTDL.markCancelled();
        break;

      case "error":
        if (job.active) {
          YTDL.failJob(msg.error || "Download failed", msg.code);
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
          YTDL.failJob("Extension connection lost");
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

  function fetchFormats(videoId) {
    const cached = YTDL.cachedFormats(videoId);
    if (cached) return Promise.resolve({ ok: true, data: cached });

    const existing = YTDL.formatRequests.get(videoId);
    if (existing) return existing;

    const request = send({
      type: "YTDL_FORMATS",
      url: YTDL.videoUrlFor(videoId)
    })
      .then((response) => {
        if (response.ok && response.data && Array.isArray(response.data.formats)) {
          YTDL.setCachedFormats(videoId, response.data);
        }
        return response;
      })
      .finally(() => {
        YTDL.formatRequests.delete(videoId);
      });

    YTDL.formatRequests.set(videoId, request);
    return request;
  }

  let pageBridgeSeq = 0;

  function fetchPageFormats(videoId) {
    return new Promise((resolve) => {
      const reqId = `pb-${++pageBridgeSeq}`;
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        resolve(null);
      }, 150);

      function onMessage(event) {
        if (
          event.source !== window ||
          !event.data ||
          event.data.type !== "YTDL_PAGE_PLAYER_RES" ||
          event.data.reqId !== reqId
        ) {
          return;
        }
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(YTDL.normalizePagePlayerData(event.data.data));
      }

      window.addEventListener("message", onMessage);
      window.postMessage({ type: "YTDL_PAGE_PLAYER_REQ", reqId, videoId }, "*");
    });
  }

  function scheduleWarmFormats() {
    if (warmTimer) {
      clearTimeout(warmTimer);
      warmTimer = null;
    }
    if (!YTDL.isVideoPage()) return;
    const videoId = YTDL.currentVideoId();
    if (!videoId || YTDL.cachedFormats(videoId) || YTDL.formatRequests.has(videoId)) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (YTDL.isVideoPage() && YTDL.currentVideoId() === videoId && !YTDL.cachedFormats(videoId)) {
        fetchFormats(videoId);
      }
    }, 0);
  }

  YTDL.send = send;
  YTDL.fetchFormats = fetchFormats;
  YTDL.fetchPageFormats = fetchPageFormats;
  YTDL.scheduleWarmFormats = scheduleWarmFormats;
  YTDL.handleJobEvent = handleJobEvent;

  YTDL.ensureFonts();
  YTDL.loadPremiereSetting();
  YTDL.initYoutube();
})();
