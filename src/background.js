const NATIVE_HOST = "com.ytdownload.host";
const USE_COOKIES_KEY = "ytdlUseCookies";

let nativePort = null;
let requestSeq = 0;

const pendingRequests = new Map();
const requestOwners = new Map();
const activeJobs = new Map();
const pendingChromeDownloads = new Map();
const contentPorts = new Set();

function validJobId(value) {
  return typeof value === "string" && /^[a-f0-9]{8,64}$/i.test(value);
}

function sanitizeFilename(name, fallback) {
  let out = String(name || fallback || "youtube-download")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!out) out = "youtube-download";
  if (out.length > 160) {
    const dot = out.lastIndexOf(".");
    if (dot > 20) out = out.slice(0, 150) + out.slice(dot);
    else out = out.slice(0, 160);
  }
  return out;
}

function classifyNativeError(rawMessage) {
  const text = String(rawMessage || "");
  const extId = chrome.runtime.id || "<EXTENSION_ID>";

  if (/not found/i.test(text)) {
    return {
      code: "host_not_installed",
      error: `Native host is not registered. Run host\\install-host.ps1 ${extId}`
    };
  }
  if (/forbidden/i.test(text)) {
    return {
      code: "host_forbidden",
      error: `Extension ID is not allowed by native host. Re-run host\\install-host.ps1 ${extId}`
    };
  }
  if (/exited|disconnected/i.test(text)) {
    return {
      code: "host_exited",
      error: "Native host exited unexpectedly. Check host\\native-host.log for details."
    };
  }
  return {
    code: "host_error",
    error: text || "Native Messaging connection failed"
  };
}

function findTargetPort(owner) {
  if (!owner) return null;
  if (owner.contentPort && contentPorts.has(owner.contentPort)) {
    return owner.contentPort;
  }
  if (owner.tabId != null) {
    for (const port of contentPorts) {
      if (port.sender && port.sender.tab && port.sender.tab.id === owner.tabId) {
        return port;
      }
    }
  }
  return null;
}

function forwardJobEvent(owner, payload) {
  const targetPort = findTargetPort(owner);
  if (!targetPort) return;
  try {
    targetPort.postMessage(payload);
  } catch {}
}

function maybeDisconnectIdleNativePort() {
  if (
    nativePort &&
    contentPorts.size === 0 &&
    activeJobs.size === 0 &&
    pendingChromeDownloads.size === 0 &&
    pendingRequests.size === 0
  ) {
    try {
      nativePort.disconnect();
    } catch {}
    nativePort = null;
  }
}

async function handoffToBrowserDownloads(jobId, data, owner, requestId) {
  if (!data || !data.handoffUrl) {
    forwardJobEvent(owner, {
      type: "YTDL_JOB_EVENT",
      event: "saved",
      jobId,
      data: {
        jobId,
        filename: (data && data.filename) || "",
        filePath: (data && data.filePath) || ""
      }
    });
    if (jobId) activeJobs.delete(jobId);
    if (requestId) requestOwners.delete(requestId);
    maybeDisconnectIdleNativePort();
    return;
  }

  forwardJobEvent(owner, {
    type: "YTDL_JOB_EVENT",
    event: "saving",
    jobId,
    data: { jobId, filename: data.filename || "" }
  });

  const filename = sanitizeFilename(data.filename, "youtube-download");
  try {
    const downloadId = await chrome.downloads.download({
      url: data.handoffUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    if (typeof downloadId === "number") {
      pendingChromeDownloads.set(downloadId, { jobId, owner, requestId });
      return;
    }
    throw new Error("Chrome did not return a downloadId");
  } catch (err) {
    // Fall back to direct file move if browser download is blocked
    const fallback = await sendToNative("fallbackSave", { jobId }, 15000);
    if (jobId) activeJobs.delete(jobId);
    if (requestId) requestOwners.delete(requestId);

    if (fallback.ok && fallback.data) {
      forwardJobEvent(owner, {
        type: "YTDL_JOB_EVENT",
        event: "saved",
        jobId,
        data: fallback.data
      });
    } else {
      forwardJobEvent(owner, {
        type: "YTDL_JOB_EVENT",
        event: "error",
        jobId,
        error: String((err && err.message) || err)
      });
    }
    maybeDisconnectIdleNativePort();
  }
}

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(async (delta) => {
    if (!delta || typeof delta.id !== "number") return;
    const entry = pendingChromeDownloads.get(delta.id);
    if (!entry || !delta.state || !delta.state.current) return;

    const state = delta.state.current;
    if (state !== "complete" && state !== "interrupted") return;

    pendingChromeDownloads.delete(delta.id);
    const { jobId, owner, requestId } = entry;
    if (jobId) activeJobs.delete(jobId);
    if (requestId) requestOwners.delete(requestId);

    await sendToNative("releaseJob", { jobId }, 5000);

    if (state === "complete") {
      let filePath = "";
      let filename = "";
      try {
        const [item] = await chrome.downloads.search({ id: delta.id });
        if (item && item.filename) {
          filePath = item.filename;
          filename = item.filename.split(/[\\/]/).pop() || "";
        }
      } catch {}

      forwardJobEvent(owner, {
        type: "YTDL_JOB_EVENT",
        event: "saved",
        jobId,
        downloadId: delta.id,
        data: { jobId, downloadId: delta.id, filename, filePath }
      });
    } else {
      const errCode = delta.error && delta.error.current;
      if (errCode === "USER_CANCELED") {
        forwardJobEvent(owner, {
          type: "YTDL_JOB_EVENT",
          event: "cancelled",
          jobId
        });
      } else {
        forwardJobEvent(owner, {
          type: "YTDL_JOB_EVENT",
          event: "error",
          jobId,
          error: errCode ? `Browser download interrupted (${errCode})` : "Browser download interrupted"
        });
      }
    }

    maybeDisconnectIdleNativePort();
  });
}

function handleNativeMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  const requestId = msg.requestId || null;
  const isAsyncJobEvent =
    msg.type === "progress" || msg.type === "done" || msg.type === "cancelled";
  if (requestId && !isAsyncJobEvent && pendingRequests.has(requestId)) {
    const entry = pendingRequests.get(requestId);
    clearTimeout(entry.timer);
    pendingRequests.delete(requestId);

    const owner = requestOwners.get(requestId);
    if (
      (entry.action === "download" || entry.action === "downloadAsset") &&
      msg.ok &&
      msg.data &&
      msg.data.jobId
    ) {
      if (owner) {
        activeJobs.set(msg.data.jobId, {
          requestId,
          contentPort: owner.contentPort,
          tabId: owner.tabId
        });
      }
    }
    requestOwners.delete(requestId);

    entry.resolve(
      msg.ok
        ? { ok: true, data: msg.data }
        : { ok: false, error: msg.error || "Native host error", code: msg.code }
    );
    return;
  }

  if (
    msg.type === "progress" ||
    msg.type === "done" ||
    msg.type === "error" ||
    msg.type === "cancelled"
  ) {
    const jobId = msg.jobId || (msg.data && msg.data.jobId) || "";
    const owner =
      (jobId && activeJobs.get(jobId)) || (requestId && requestOwners.get(requestId)) || null;

    if (msg.type === "done") {
      handoffToBrowserDownloads(jobId, msg.data, owner, requestId);
      return;
    }

    if (owner) {
      forwardJobEvent(owner, {
        type: "YTDL_JOB_EVENT",
        event: msg.type,
        jobId,
        data: msg.data || null,
        error: msg.error || null
      });
    }

    if (msg.type === "error" || msg.type === "cancelled") {
      if (jobId) activeJobs.delete(jobId);
      if (requestId) requestOwners.delete(requestId);
      maybeDisconnectIdleNativePort();
    }
  }
}

function handleNativeDisconnect() {
  const rawError = chrome.runtime.lastError ? chrome.runtime.lastError.message : "";
  const classified = classifyNativeError(rawError);
  nativePort = null;

  for (const [requestId, entry] of pendingRequests) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: classified.error, code: classified.code });
    requestOwners.delete(requestId);
  }
  pendingRequests.clear();

  for (const [jobId, owner] of activeJobs) {
    forwardJobEvent(owner, {
      type: "YTDL_JOB_EVENT",
      event: "error",
      jobId,
      error: classified.error,
      code: classified.code
    });
  }
  activeJobs.clear();
  pendingChromeDownloads.clear();
  requestOwners.clear();
}

function ensureNativePort() {
  if (nativePort) return { port: nativePort, error: null };
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    port.onMessage.addListener(handleNativeMessage);
    port.onDisconnect.addListener(handleNativeDisconnect);
    nativePort = port;
    return { port, error: null };
  } catch (err) {
    const classified = classifyNativeError(err && err.message ? err.message : String(err));
    return { port: null, error: classified };
  }
}

function sendToNative(action, payload = {}, timeoutMs = 15000, ownerPort = null) {
  const { port, error } = ensureNativePort();
  if (!port) {
    return Promise.resolve({ ok: false, error: error.error, code: error.code });
  }

  const requestId = `req-${++requestSeq}`;
  if (ownerPort) {
    requestOwners.set(requestId, {
      contentPort: ownerPort,
      tabId: ownerPort.sender && ownerPort.sender.tab ? ownerPort.sender.tab.id : null
    });
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingRequests.has(requestId)) {
        pendingRequests.delete(requestId);
        requestOwners.delete(requestId);
        resolve({ ok: false, error: "timeout", code: "timeout" });
      }
    }, timeoutMs);

    pendingRequests.set(requestId, { resolve, timer, action });

    try {
      port.postMessage({ requestId, action, ...payload });
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(requestId);
      requestOwners.delete(requestId);
      const classified = classifyNativeError(err && err.message ? err.message : String(err));
      nativePort = null;
      resolve({ ok: false, error: classified.error, code: classified.code });
    }
  });
}

async function shouldUseCookies() {
  try {
    if (chrome.storage && chrome.storage.local) {
      const items = await chrome.storage.local.get({ [USE_COOKIES_KEY]: true });
      return items[USE_COOKIES_KEY] !== false;
    }
  } catch {}
  return true;
}

async function getYouTubeNetscapeCookies() {
  try {
    if (!chrome.cookies || typeof chrome.cookies.getAll !== "function") return "";
    const cookies = await chrome.cookies.getAll({ domain: "youtube.com" });
    if (!Array.isArray(cookies) || cookies.length === 0) return "";

    const sanitizeField = (val) => String(val == null ? "" : val).replace(/[\r\n\t]/g, "");
    const lines = ["# Netscape HTTP Cookie File"];
    for (const c of cookies) {
      if (!c || !c.domain || !c.name) continue;
      const rawDomain = sanitizeField(c.domain);
      const domain = !c.hostOnly && !rawDomain.startsWith(".") ? `.${rawDomain}` : rawDomain;
      const includeSubdomains = c.hostOnly ? "FALSE" : "TRUE";
      const cookiePath = sanitizeField(c.path || "/");
      const secure = c.secure ? "TRUE" : "FALSE";
      const expiration = c.expirationDate ? Math.floor(c.expirationDate) : 0;
      lines.push(
        `${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiration}\t${sanitizeField(c.name)}\t${sanitizeField(c.value)}`
      );
    }
    return lines.length > 1 ? `${lines.join("\n")}\n` : "";
  } catch {
    return "";
  }
}

async function handleExtensionMessage(msg, sender, contentPort = null) {
  switch (msg.type) {
    case "YTDL_PING":
      return sendToNative("ping", {}, 4000);

    case "YTDL_HEALTH":
      return sendToNative("health", {}, 8000);

    case "YTDL_GET_YTDLP_VERSION":
      return sendToNative("getYtDlpVersion", {}, 15000);

    case "YTDL_UPDATE_YTDLP": {
      const res = await sendToNative("updateYtDlp", {}, 120000);
      return {
        ok: Boolean(res.ok),
        message: (res.data && res.data.message) || res.error || "Failed to update yt-dlp",
        version: (res.data && res.data.version) || null,
        code: res.code || null
      };
    }

    case "YTDL_FORMATS": {
      const cookiesTxt = (await shouldUseCookies()) ? await getYouTubeNetscapeCookies() : "";
      return sendToNative(
        "formats",
        {
          url: msg.url,
          ...(cookiesTxt ? { cookiesTxt } : {})
        },
        90000
      );
    }

    case "YTDL_START": {
      const cookiesTxt = (await shouldUseCookies()) ? await getYouTubeNetscapeCookies() : "";
      return sendToNative(
        "download",
        {
          url: msg.url,
          formatId: msg.formatId,
          kind: msg.kind,
          ext: msg.ext,
          title: msg.title,
          premiereReady: Boolean(msg.premiereReady),
          ...(typeof msg.vcodec === "string" ? { vcodec: msg.vcodec } : {}),
          ...(typeof msg.acodec === "string" ? { acodec: msg.acodec } : {}),
          ...(msg.clip ? { clip: msg.clip } : {}),
          ...(typeof msg.duration === "number" ? { duration: msg.duration } : {}),
          ...(cookiesTxt ? { cookiesTxt } : {})
        },
        15000,
        contentPort
      );
    }

    case "YTDL_DOWNLOAD_ASSET": {
      const cookiesTxt = (await shouldUseCookies()) ? await getYouTubeNetscapeCookies() : "";
      return sendToNative(
        "downloadAsset",
        {
          url: msg.url,
          type: msg.assetType,
          ...(typeof msg.lang === "string" ? { lang: msg.lang } : {}),
          ...(typeof msg.auto === "boolean" ? { auto: msg.auto } : {}),
          ...(cookiesTxt ? { cookiesTxt } : {})
        },
        15000,
        contentPort
      );
    }

    case "YTDL_SAVE_TEXT_ASSET": {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (!content) return { ok: false, error: "Empty asset content" };
      const filename = sanitizeFilename(msg.filename, "subtitles.srt");
      const url = `data:text/plain;charset=utf-8,${encodeURIComponent(content)}`;
      try {
        const downloadId = await chrome.downloads.download({
          url,
          filename,
          saveAs: false,
          conflictAction: "uniquify"
        });
        if (typeof downloadId !== "number") {
          return { ok: false, error: "Chrome did not return a downloadId" };
        }
        return { ok: true, data: { downloadId, filename } };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    }

    case "YTDL_STATUS":
      if (!validJobId(msg.jobId)) return { ok: false, error: "invalid_job_id" };
      return sendToNative("status", { jobId: msg.jobId }, 5000);

    case "YTDL_CANCEL":
      if (!validJobId(msg.jobId)) return { ok: false, error: "invalid_job_id" };
      return sendToNative("cancel", { jobId: msg.jobId }, 8000);

    case "YTDL_REVEAL_FILE":
      if (typeof msg.filePath !== "string" || !msg.filePath.trim()) {
        return { ok: false, error: "File path is unavailable" };
      }
      return sendToNative("revealFile", { filePath: msg.filePath }, 5000);

    case "YTDL_OPEN_FOLDER": {
      if (Number.isInteger(msg.downloadId) && chrome.downloads && typeof chrome.downloads.show === "function") {
        try {
          chrome.downloads.show(msg.downloadId);
          return { ok: true, data: { downloadId: msg.downloadId } };
        } catch {}
      }
      const res = await sendToNative(
        "openFolder",
        { filePath: typeof msg.filePath === "string" ? msg.filePath : "" },
        5000
      );
      if (!res.ok && chrome.downloads && typeof chrome.downloads.showDefaultFolder === "function") {
        try {
          chrome.downloads.showDefaultFolder();
          return { ok: true, data: { fallback: true } };
        } catch {}
      }
      return res;
    }

    case "YTDL_OPEN_SETUP":
      try {
        await chrome.tabs.create({ url: chrome.runtime.getURL("src/setup.html") });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }

    default:
      return { ok: false, error: "unknown_message" };
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== "ytdl-content") return;
  contentPorts.add(port);

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("YTDL_")) return;
    const clientRequestId = msg.clientRequestId || null;

    handleExtensionMessage(msg, port.sender, port)
      .catch((err) => ({ ok: false, error: String((err && err.message) || err) }))
      .then((response) => {
        if (!contentPorts.has(port)) return;
        try {
          port.postMessage({
            type: "YTDL_RESPONSE",
            clientRequestId,
            response
          });
        } catch {}
      });
  });

  port.onDisconnect.addListener(() => {
    contentPorts.delete(port);
    maybeDisconnectIdleNativePort();
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("YTDL_")) return false;
  handleExtensionMessage(msg, sender, null).then(sendResponse, (err) =>
    sendResponse({ ok: false, error: String((err && err.message) || err) })
  );
  return true;
});
