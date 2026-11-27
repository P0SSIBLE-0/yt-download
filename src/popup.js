const dot = document.getElementById("dot");
const statusTitle = document.getElementById("status-title");
const statusSub = document.getElementById("status-sub");
const installCmdInput = document.getElementById("install-cmd");
const copyBtn = document.getElementById("copy-cmd");
const testButton = document.getElementById("test");
const openFolderButton = document.getElementById("open-folder");
const guideButton = document.getElementById("guide");
const updateYtDlpButton = document.getElementById("update-ytdlp");
const ytDlpStatusEl = document.getElementById("ytdlp-status");
const useCookiesCheckbox = document.getElementById("use-cookies");
const USE_COOKIES_KEY = "ytdlUseCookies";

const extId = chrome.runtime.id || "<EXTENSION_ID>";
installCmdInput.value = `.\\host\\install-host.ps1 ${extId}`;

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response || { ok: false, error: "no_response" });
      }
    });
  });
}

function setStatus(kind, title, sub) {
  dot.className = `dot ${kind}`;
  statusTitle.textContent = title;
  statusSub.textContent = sub;
  statusSub.title = sub;
}

async function testConnection() {
  setStatus("checking", "Checking native host…", "com.ytdownload.host");
  const response = await send({ type: "YTDL_HEALTH" });

  if (response.ok && response.data && response.data.ok) {
    const version = response.data.ytdlp || "unknown";
    const ffmpeg = response.data.ffmpeg ? "ffmpeg ready" : "ffmpeg missing";
    setStatus("online", "Native host ready", `yt-dlp ${version} · ${ffmpeg}`);
    return;
  }

  if (response.ok && response.data && !response.data.ok) {
    setStatus("offline", "Tool missing", response.data.error || "yt-dlp was not found");
    return;
  }

  const title =
    response.code === "host_not_installed" || response.code === "host_forbidden"
      ? "Host not registered"
      : "Native host offline";
  const reason =
    response.error === "timeout"
      ? "The native host did not respond in time"
      : response.error || `Run .\\host\\install-host.ps1 ${extId}`;
  setStatus("offline", title, reason);
}

copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(installCmdInput.value);
    copyBtn.textContent = "Copied!";
    setTimeout(() => {
      copyBtn.textContent = "Copy command";
    }, 1500);
  } catch {
    installCmdInput.select();
  }
});

testButton.addEventListener("click", () => {
  testConnection();
  refreshYtDlpVersion();
});

openFolderButton.addEventListener("click", async () => {
  await send({ type: "YTDL_OPEN_FOLDER" });
});

guideButton.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/setup.html") });
});

if (useCookiesCheckbox && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({ [USE_COOKIES_KEY]: true }, (items) => {
    useCookiesCheckbox.checked = items[USE_COOKIES_KEY] !== false;
  });
  useCookiesCheckbox.addEventListener("change", () => {
    chrome.storage.local.set({ [USE_COOKIES_KEY]: useCookiesCheckbox.checked });
  });
}

function setYtDlpStatus(message, tone = "") {
  if (!ytDlpStatusEl) return;
  ytDlpStatusEl.textContent = message;
  ytDlpStatusEl.title = message;
  ytDlpStatusEl.className = `muted-status${tone ? ` ${tone}` : ""}`;
}

async function refreshYtDlpVersion() {
  if (!ytDlpStatusEl) return;
  setYtDlpStatus("Checking version…");
  const response = await send({ type: "YTDL_GET_YTDLP_VERSION" });
  if (response.ok && response.data && response.data.version) {
    setYtDlpStatus(`Version ${response.data.version}`);
  } else {
    const reason =
      (response.data && response.data.message) ||
      response.error ||
      "Unable to check yt-dlp version";
    setYtDlpStatus(reason, "is-warn");
  }
}

async function runYtDlpUpdate() {
  if (!updateYtDlpButton || updateYtDlpButton.disabled) return;
  updateYtDlpButton.disabled = true;
  updateYtDlpButton.innerHTML =
    '<span class="btn-spinner" aria-hidden="true"></span><span>Updating...</span>';
  setYtDlpStatus("Checking for updates…");

  const response = await send({ type: "YTDL_UPDATE_YTDLP" });
  updateYtDlpButton.disabled = false;
  updateYtDlpButton.textContent = "Update yt-dlp";

  if (response && response.ok) {
    setYtDlpStatus(response.message || "Already up to date", "is-ok");
    testConnection();
  } else {
    const msg = (response && (response.message || response.error)) || "Failed to update yt-dlp";
    setYtDlpStatus(msg, "is-warn");
  }
}

if (updateYtDlpButton) {
  updateYtDlpButton.addEventListener("click", runYtDlpUpdate);
}

testConnection();
refreshYtDlpVersion();
