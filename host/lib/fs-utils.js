"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runCommand } = require("./process-manager");

const MIME_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt"
};

const ALLOWED_HOSTS = new Set([
  "www.youtube.com",
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be"
]);

function validateUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== "https:") return null;
    if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function cleanError(stderr) {
  const lines = String(stderr || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLines = lines.filter((line) => /^ERROR:/i.test(line));
  const detailLine = [...errorLines]
    .reverse()
    .find((line) => !/^ERROR:\s*Postprocessing:\s*Conversion failed!?$/i.test(line));
  const lastError = errorLines[errorLines.length - 1] || lines[lines.length - 1] || "";
  const chosen = detailLine || lastError;
  return chosen.replace(/^ERROR:\s*/i, "").slice(0, 400) || "yt-dlp failed";
}

function formatHMS(totalSeconds) {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseClipTimestamp(raw, { allowInf = false } = {}) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return null;
  if (allowInf && /^inf$/i.test(text)) return { raw: "inf", seconds: Infinity };

  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    return { raw: formatHMS(seconds), seconds };
  }

  const parts = text.split(":");
  if (parts.length === 2 || parts.length === 3) {
    if (parts.some((p, i) => !/^\d{1,2}$/.test(p) && !(i === 0 && /^\d+$/.test(p)))) {
      return null;
    }
    const nums = parts.map((p) => Number(p));
    let h = 0;
    let m = 0;
    let s = 0;
    if (parts.length === 2) {
      [m, s] = nums;
    } else {
      [h, m, s] = nums;
      if (m >= 60) return null;
    }
    if (s >= 60) return null;
    const seconds = h * 3600 + m * 60 + s;
    return { raw: formatHMS(seconds), seconds };
  }

  return null;
}

function normalizeClip(clip) {
  if (clip == null) return null;
  if (typeof clip !== "object" || Array.isArray(clip)) {
    const err = new Error("Invalid clip configuration");
    err.statusCode = 400;
    throw err;
  }

  const startRaw =
    clip.start == null || String(clip.start).trim() === "" ? "00:00:00" : clip.start;
  const endRaw = clip.end == null || String(clip.end).trim() === "" ? "inf" : clip.end;

  const start = parseClipTimestamp(startRaw);
  const end = parseClipTimestamp(endRaw, { allowInf: true });
  if (!start || !end) {
    const err = new Error("Invalid clip timestamp format");
    err.statusCode = 400;
    throw err;
  }
  if (end.seconds !== Infinity && start.seconds >= end.seconds) {
    const err = new Error("Clip start time must be before end time");
    err.statusCode = 400;
    throw err;
  }

  return {
    start: start.raw,
    end: end.raw,
    exactCuts: clip.exactCuts !== false
  };
}

function clipDurationSeconds(clip, videoDuration) {
  if (!clip) return null;
  const start = parseClipTimestamp(clip.start);
  const end = parseClipTimestamp(clip.end, { allowInf: true });
  if (!start || !end) return null;
  if (end.seconds !== Infinity) {
    return Math.max(0.1, end.seconds - start.seconds);
  }
  const total = Number(videoDuration);
  if (Number.isFinite(total) && total > start.seconds) {
    return Math.max(0.1, total - start.seconds);
  }
  return null;
}

function expandEnvVars(value) {
  return String(value).replace(/%([^%]+)%/g, (_, name) => process.env[name] || `%${name}%`);
}

function uniqueTargetPath(dir, filename) {
  const safeName =
    String(filename || "youtube-download")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      .replace(/^\.+/, "")
      .trim() || "youtube-download";
  const parsed = path.parse(safeName);
  let candidate = path.join(dir, safeName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${counter})${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}

async function moveFile(src, dest) {
  try {
    await fs.promises.rename(src, dest);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      await fs.promises.copyFile(src, dest);
      await fs.promises.unlink(src);
    } else {
      throw err;
    }
  }
}

async function resolveDownloadsDir() {
  let resolved = path.join(os.homedir(), "Downloads");
  if (process.platform === "win32") {
    const reg = await runCommand(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
        "/v",
        "{374DE290-123F-4565-9164-39C4925E467B}"
      ],
      4000
    );
    if (reg.code === 0 && reg.stdout) {
      const match = reg.stdout.match(/REG_(?:EXPAND_)?SZ\s+(.+)/i);
      if (match && match[1]) {
        const expanded = expandEnvVars(match[1].trim());
        if (expanded && !/%[^%]+%/.test(expanded)) {
          resolved = expanded;
        }
      }
    }
  }
  return resolved;
}

async function openFolder({ filePath, downloadsDir, jobs }) {
  let targetFile = "";

  if (filePath && typeof filePath === "string") {
    const resolved = path.resolve(filePath);
    const rel = path.relative(path.resolve(downloadsDir), resolved);
    const insideDownloads = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    const matchesJob = jobs ? [...jobs.values()].some((job) => job.filePath === resolved) : false;
    if ((insideDownloads || matchesJob) && fs.existsSync(resolved)) {
      targetFile = resolved;
    }
  }

  if (process.platform === "win32") {
    const args = targetFile ? [`/select,"${targetFile}"`] : [`"${downloadsDir}"`];
    const child = spawn("explorer.exe", args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      windowsVerbatimArguments: true
    });
    child.unref();
  } else if (process.platform === "darwin") {
    const args = targetFile ? ["-R", targetFile] : [downloadsDir];
    const child = spawn("open", args, { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [downloadsDir], { detached: true, stdio: "ignore" });
    child.unref();
  }

  return { path: targetFile || downloadsDir };
}

function cleanupJobDir(job) {
  if (!job || !job.dir) return;
  try {
    fs.rmSync(job.dir, { recursive: true, force: true });
  } catch {}
}

module.exports = {
  MIME_TYPES,
  ALLOWED_HOSTS,
  validateUrl,
  cleanError,
  formatHMS,
  formatEta,
  parseClipTimestamp,
  normalizeClip,
  clipDurationSeconds,
  expandEnvVars,
  uniqueTargetPath,
  moveFile,
  resolveDownloadsDir,
  openFolder,
  cleanupJobDir
};
