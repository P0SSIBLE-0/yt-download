const dot = document.getElementById("dot");
const statusTitle = document.getElementById("status-title");
const statusSub = document.getElementById("status-sub");
const installCmdInput = document.getElementById("install-cmd");
const copyBtn = document.getElementById("copy-cmd");
const testButton = document.getElementById("test");
const openFolderButton = document.getElementById("open-folder");
const guideButton = document.getElementById("guide");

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

testButton.addEventListener("click", testConnection);

openFolderButton.addEventListener("click", async () => {
  await send({ type: "YTDL_OPEN_FOLDER" });
});

guideButton.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/setup.html") });
});

testConnection();
