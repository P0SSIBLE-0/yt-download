"use strict";

const { EventEmitter } = require("events");
const { spawn, execFileSync } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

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

const MAX_ACTIVE_JOBS = 3;
const ACTIVE_JOB_TTL = 6 * 60 * 60 * 1000;
const FINISHED_JOB_TTL = 6 * 60 * 60 * 1000;
const FORMATS_CACHE_TTL = 5 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 150;
const MAX_MESSAGE_BYTES = 950 * 1024;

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

function runCommand(command, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err.message || err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        killProcessTree(child);
        stderr += "\nTimed out";
      }
    }, timeoutMs);

    child.stdout.on("data", (data) => {
      stdout += data.toString("utf8");
      if (stdout.length > 40 * 1024 * 1024) {
        killProcessTree(child);
      }
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString("utf8");
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024);
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err.message || err) });
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function killProcessTree(child, sync = false) {
  if (!child || child.killed) return;
  const pid = child.pid;
  if (process.platform === "win32" && pid) {
    try {
      if (sync) {
        execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 3000
        });
        return;
      }
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore"
      });
      killer.on("error", () => {});
      killer.unref();
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

function extractCaptionLanguages(captionMap) {
  if (!captionMap || typeof captionMap !== "object") return [];
  const entries = [];
  for (const [code, tracks] of Object.entries(captionMap)) {
    const cleanCode = String(code || "").trim();
    if (!cleanCode || cleanCode === "live_chat") continue;
    const first = Array.isArray(tracks) ? tracks.find((t) => t && t.name) : null;
    const name = first && first.name ? String(first.name).trim().slice(0, 80) : cleanCode;
    entries.push({ code: cleanCode.slice(0, 24), name });
  }
  return entries;
}

function normalizeFormats(info) {
  const formats = [];
  const seen = new Set();
  const duration = Number(info.duration) || 0;

  for (const format of info.formats || []) {
    if (!format || format.has_drm) continue;
    if (!format.url && !format.manifest_url) continue;
    const hasVideo = Boolean(format.vcodec && format.vcodec !== "none");
    const hasAudio = Boolean(format.acodec && format.acodec !== "none");
    if (!hasVideo && !hasAudio) continue;
    if (format.ext === "mhtml" || format.protocol === "mhtml") continue;
    if (/-drc$/i.test(String(format.format_id))) continue;

    const kind = hasVideo && hasAudio ? "av" : hasVideo ? "video" : "audio";
    const key = String(format.format_id);
    if (seen.has(key)) continue;
    seen.add(key);

    let filesize = format.filesize || format.filesize_approx || null;
    let filesizeEstimated = false;
    if (!filesize && duration && format.tbr) {
      filesize = Math.round(((format.tbr * 1000) / 8) * duration);
      filesizeEstimated = true;
    }

    formats.push({
      id: key,
      ext: format.ext || (kind === "audio" ? "m4a" : "mp4"),
      kind,
      height: format.height || null,
      width: format.width || null,
      fps: format.fps || null,
      vcodec: format.vcodec || "none",
      acodec: format.acodec || "none",
      dynamicRange: format.dynamic_range || null,
      filesize,
      filesizeEstimated,
      tbr: format.tbr || null,
      abr: format.abr || null,
      formatNote: String(format.format_note || "").slice(0, 80),
      quality: String(format.quality || "").slice(0, 40),
      protocol: String(format.protocol || "").slice(0, 32)
    });
  }

  const normalized = {
    id: String(info.id || ""),
    title: String(info.title || "YouTube video").slice(0, 300),
    uploader: String(info.uploader || info.channel || "").slice(0, 160),
    duration: info.duration || null,
    thumbnail: typeof info.thumbnail === "string" ? info.thumbnail.slice(0, 500) : null,
    isLive: Boolean(
      info.is_live || info.live_status === "is_live" || info.live_status === "is_upcoming"
    ),
    subtitles: extractCaptionLanguages(info.subtitles),
    automatic_captions: extractCaptionLanguages(info.automatic_captions),
    formats
  };

  // Guard against Chrome's 1 MB Native Messaging host-to-extension message limit
  while (
    normalized.formats.length > 0 &&
    Buffer.byteLength(JSON.stringify(normalized), "utf8") > MAX_MESSAGE_BYTES
  ) {
    normalized.formats.pop();
  }
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > MAX_MESSAGE_BYTES) {
    normalized.automatic_captions = normalized.automatic_captions.slice(0, 25);
  }

  return normalized;
}

function isH264Codec(codec) {
  return /^(?:avc1|avc|h264)\b/i.test(String(codec || "").trim());
}

function isNonH264Codec(codec) {
  const text = String(codec || "").trim();
  return Boolean(text && text.toLowerCase() !== "none" && !isH264Codec(text));
}

function isAacCodec(codec) {
  return /^(?:mp4a|aac)\b/i.test(String(codec || "").trim());
}

function resolveFfprobePath(ffmpegPath) {
  if (process.env.FFPROBE) return process.env.FFPROBE;
  const text = String(ffmpegPath || "").trim();
  if (text && (text.includes(path.sep) || text.includes("/"))) {
    const exeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
    const candidate = path.join(path.dirname(text), exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return "ffprobe";
}

async function probeMedia(ffprobePath, filePath) {
  const res = await runCommand(
    ffprobePath,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,codec_name,pix_fmt",
      "-of",
      "json",
      filePath
    ],
    20000
  );
  if (res.code !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((s) => s && s.codec_type === "video") || null;
    const audio = streams.find((s) => s && s.codec_type === "audio") || null;
    const rawDuration = parsed.format && Number(parsed.format.duration);
    return {
      videoCodec: video && video.codec_name ? String(video.codec_name).toLowerCase() : "",
      audioCodec: audio && audio.codec_name ? String(audio.codec_name).toLowerCase() : "",
      pixFmt: video && video.pix_fmt ? String(video.pix_fmt).toLowerCase() : "",
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio),
      duration: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null
    };
  } catch {
    return null;
  }
}

function selectorFor(formatId, kind, ext) {
  if (kind !== "video") return formatId;
  if (ext === "mp4") return `${formatId}+bestaudio[ext=m4a]/${formatId}+bestaudio/best`;
  if (ext === "webm") return `${formatId}+bestaudio[ext=webm]/${formatId}+bestaudio/best`;
  return `${formatId}+bestaudio/best`;
}

function mergeFormatFor(ext, fallbackMkv = false) {
  if (fallbackMkv) return "mkv";
  if (ext === "webm") return "webm/mkv";
  return "mp4/mkv";
}

function formatHMS(totalSeconds) {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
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

function buildDownloadArgs({
  target,
  formatId,
  kind,
  ext,
  dir,
  clip,
  fallbackMkv = false,
  premiereReady = false,
  vcodec = "",
  rawIntermediate = false
}) {
  const startTag = clip ? clip.start.replace(/:/g, "-") : "";
  const endTag = clip ? clip.end.replace(/:/g, "-") : "";
  const outputTemplate = clip
    ? path.join(
        dir,
        `%(title).${rawIntermediate ? 110 : 115}s [%(id)s] [${startTag}_${endTag}]${rawIntermediate ? ".raw" : ""}.%(ext)s`
      )
    : path.join(
        dir,
        rawIntermediate ? "%(title).135s [%(id)s].raw.%(ext)s" : "%(title).140s [%(id)s].%(ext)s"
      );

  const premiereVideo = Boolean(premiereReady && kind !== "audio");
  const mergeOutput = premiereVideo
    ? fallbackMkv || rawIntermediate
      ? "mkv"
      : "mp4"
    : mergeFormatFor(ext, fallbackMkv);

  const args = [
    "--no-playlist",
    "--newline",
    "--no-warnings",
    "--no-mtime",
    "--concurrent-fragments",
    "4",
    "--retries",
    "3",
    "--merge-output-format",
    mergeOutput,
    "--progress-template",
    "download:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s"
  ];

  if (premiereVideo) {
    const cleanId = String(formatId || "").trim();
    const hasExplicitFormat = Boolean(cleanId && !/^(auto|best)$/i.test(cleanId));
    const forcedNonH264 = hasExplicitFormat && isNonH264Codec(vcodec);
    if (!hasExplicitFormat) {
      args.push("-S", "vcodec:h264,acodec:m4a");
    } else if (!forcedNonH264) {
      args.push("-S", "vcodec:h264,acodec:m4a", "-f", selectorFor(cleanId, kind, "mp4"));
    } else {
      args.push("-f", selectorFor(cleanId, kind, ext));
    }
  } else {
    args.push("-f", selectorFor(formatId, kind, ext));
  }

  if (clip) {
    args.push("--download-sections", `*${clip.start}-${clip.end}`);
    if (clip.exactCuts) {
      args.push("--force-keyframes-at-cuts");
    }
  }

  args.push("-o", outputTemplate, target);
  return args;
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

function parseProgressUpdate(
  rawLine,
  { clipDurationSec = null, isClip = false, inPostprocessing = false, stateOverride = null } = {}
) {
  const text = String(rawLine || "").replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!text) return null;

  const templateMatch = text.match(/^([\d.]+)%\s*\|(.*?)\|(.*)$/);
  if (templateMatch) {
    const percent = parseFloat(templateMatch[1]);
    const speed = String(templateMatch[2] || "").trim();
    const eta = String(templateMatch[3] || "").trim();
    return {
      kind: "progress",
      state: isClip ? "clipping" : "downloading",
      percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null,
      speed: /^N\/A$|^Unknown$|^$/i.test(speed) ? "" : speed,
      eta: /^N\/A$|^Unknown$|^$/i.test(eta) ? "" : eta
    };
  }

  const dlMatch = text.match(
    /^\[download\]\s+([\d.]+)%(?:\s+of\s+[^\s]+)?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/i
  );
  if (dlMatch) {
    const percent = parseFloat(dlMatch[1]);
    const speed = String(dlMatch[2] || "").trim();
    const eta = String(dlMatch[3] || "").trim();
    return {
      kind: "progress",
      state: isClip ? "clipping" : "downloading",
      percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null,
      speed: /^N\/A$|^Unknown$|^$/i.test(speed) ? "" : speed,
      eta: /^N\/A$|^Unknown$|^$/i.test(eta) ? "" : eta
    };
  }

  if (/^\[Merger\]|^Merging formats|^\[ExtractAudio\]|^\[Fixup|^\[VideoConvertor\]/i.test(text)) {
    return { kind: "stage", state: "processing", inPostprocessing: true };
  }

  if (/^\[download\]\s+(?:Destination:|Downloading section)/i.test(text)) {
    return { kind: "stage", state: isClip ? "clipping" : "downloading" };
  }

  const ffTimeMatch = text.match(/\btime=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (ffTimeMatch) {
    const elapsed =
      Number(ffTimeMatch[1]) * 3600 +
      Number(ffTimeMatch[2]) * 60 +
      Number(ffTimeMatch[3]);
    const speedMatch = text.match(/\bspeed=\s*([\d.]+)x/i);
    const bitrateMatch = text.match(/\bbitrate=\s*([^\s]+)/i);
    const sizeMatch = text.match(/\bsize=\s*([^\s]+)/i);

    const rate = speedMatch ? parseFloat(speedMatch[1]) : 0;
    const trackTimeProgress = Boolean(stateOverride || !inPostprocessing);
    let percent = null;
    if (trackTimeProgress && clipDurationSec && clipDurationSec > 0 && Number.isFinite(elapsed)) {
      percent = Math.max(0, Math.min(99, (elapsed / clipDurationSec) * 100));
    }

    const speedParts = [];
    if (speedMatch && Number.isFinite(rate) && rate > 0) {
      speedParts.push(`${rate.toFixed(rate >= 10 ? 1 : 2)}x`);
    } else if (bitrateMatch && !/^N\/A$/i.test(bitrateMatch[1])) {
      speedParts.push(bitrateMatch[1]);
    }
    if (sizeMatch && !/^N\/A$/i.test(sizeMatch[1])) {
      speedParts.push(sizeMatch[1]);
    }

    let eta = "";
    if (
      trackTimeProgress &&
      clipDurationSec &&
      clipDurationSec > 0 &&
      Number.isFinite(rate) &&
      rate > 0
    ) {
      eta = formatEta(Math.max(0, (clipDurationSec - elapsed) / rate));
    }

    return {
      kind: "progress",
      state: stateOverride || (inPostprocessing ? "processing" : isClip ? "clipping" : "downloading"),
      percent,
      speed: speedParts.join(" · "),
      eta
    };
  }

  return null;
}

function expandEnvVars(value) {
  return String(value).replace(/%([^%]+)%/g, (_, name) => process.env[name] || `%${name}%`);
}

function uniqueTargetPath(dir, filename) {
  const safeName = String(filename || "youtube-download")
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

class Downloader extends EventEmitter {
  constructor(options = {}) {
    super();
    this.ytdlp = options.ytdlp || process.env.YTDLP || "yt-dlp";
    this.ffmpeg = options.ffmpeg || process.env.FFMPEG || "ffmpeg";
    this.ffprobe = options.ffprobe || resolveFfprobePath(this.ffmpeg);
    this.maxActiveJobs = options.maxActiveJobs || MAX_ACTIVE_JOBS;
    this.customDownloadsDir = options.downloadsDir || null;
    this.jobs = new Map();
    this.formatsCache = new Map();
    this.inFlightFormats = new Map();
    this.startedAt = Date.now();
    this.toolInfo = null;
    this.downloadsDirCache = null;

    this.cleanupTimer = setInterval(() => this.cleanupExpiredJobs(), 5 * 60 * 1000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  async getDownloadsDir(ensureExists = false) {
    if (this.customDownloadsDir) {
      if (ensureExists && !fs.existsSync(this.customDownloadsDir)) {
        await fs.promises.mkdir(this.customDownloadsDir, { recursive: true });
      }
      return this.customDownloadsDir;
    }
    if (this.downloadsDirCache) {
      if (ensureExists && !fs.existsSync(this.downloadsDirCache)) {
        await fs.promises.mkdir(this.downloadsDirCache, { recursive: true });
      }
      return this.downloadsDirCache;
    }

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

    if (ensureExists && !fs.existsSync(resolved)) {
      await fs.promises.mkdir(resolved, { recursive: true });
    }
    this.downloadsDirCache = resolved;
    return resolved;
  }

  async checkTools(force = false) {
    if (this.toolInfo && !force) return this.toolInfo;
    const [yt, ff] = await Promise.all([
      runCommand(this.ytdlp, ["--version"], 15000),
      runCommand(this.ffmpeg, ["-version"], 15000)
    ]);
    this.toolInfo = {
      ytdlp: yt.code === 0 ? yt.stdout.trim().split(/\r?\n/)[0] : null,
      ffmpeg: ff.code === 0
    };
    return this.toolInfo;
  }

  async getYtDlpVersion() {
    const res = await runCommand(this.ytdlp, ["--version"], 15000);
    if (res.code !== 0 || !res.stdout.trim()) {
      return {
        ok: false,
        version: null,
        message: cleanError(res.stderr || res.stdout) || "yt-dlp was not found on PATH"
      };
    }
    const version = res.stdout.trim().split(/\r?\n/)[0].trim();
    return { ok: true, version, message: `yt-dlp ${version}` };
  }

  async updateYtDlp() {
    const res = await runCommand(this.ytdlp, ["-U"], 120000);
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`
      .replace(/\x1b\[[0-9;]*m/g, "")
      .trim();
    const lines = combined
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    this.toolInfo = null;

    const errorLine = lines.find((line) => /^ERROR:/i.test(line));
    const managedHint = lines.find((line) =>
      /installed yt-dlp with|pip|winget|scoop|choco|brew|package manager|self-update|cannot update/i.test(
        line
      )
    );

    if (res.code !== 0 || errorLine) {
      const rawMsg =
        (managedHint || errorLine || lines[lines.length - 1] || "Failed to update yt-dlp")
          .replace(/^ERROR:\s*/i, "")
          .slice(0, 320);
      return { ok: false, message: rawMsg };
    }

    const updatedMatch = combined.match(/Updated yt-dlp to\s+([^\s.!]+(?:\.[^\s.!]+)*)/i);
    const upToDateMatch = combined.match(/up to date\s*\(([^)]+)\)/i);
    let version = (updatedMatch && updatedMatch[1]) || (upToDateMatch && upToDateMatch[1]) || null;
    if (!version) {
      const verRes = await this.getYtDlpVersion();
      if (verRes.ok) version = verRes.version;
    }

    let message = "yt-dlp is up to date";
    if (updatedMatch) {
      message = `Updated to ${updatedMatch[1]}`;
    } else if (/up to date/i.test(combined)) {
      message = version ? `Already up to date (${version})` : "Already up to date";
    } else if (lines.length) {
      message = lines[lines.length - 1].slice(0, 200);
    }

    return { ok: true, version, message };
  }

  async getHealth() {
    const [tools, downloadsDir] = await Promise.all([
      this.checkTools(),
      this.getDownloadsDir()
    ]);
    return {
      ok: Boolean(tools.ytdlp),
      service: "youtube-downloader-companion",
      ytdlp: tools.ytdlp,
      ffmpeg: tools.ffmpeg,
      downloadsDir,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      error: tools.ytdlp ? undefined : "yt-dlp was not found on PATH"
    };
  }

  async fetchFormats(rawUrl, { requestId } = {}) {
    const target = validateUrl(rawUrl);
    if (!target) {
      const err = new Error("A valid YouTube URL is required");
      err.statusCode = 400;
      throw err;
    }

    const cached = this.formatsCache.get(target);
    if (cached && Date.now() - cached.at < FORMATS_CACHE_TTL) {
      this.emit("formats", { requestId, data: cached.data });
      return cached.data;
    }

    let pending = this.inFlightFormats.get(target);
    if (!pending) {
      pending = (async () => {
        const result = await runCommand(
          this.ytdlp,
          [
            "-J",
            "--no-warnings",
            "--no-playlist",
            "--no-check-formats",
            "--extractor-args",
            "youtube:skip=translated_subs",
            target
          ],
          90000
        );

        if (result.code !== 0) {
          const err = new Error(cleanError(result.stderr));
          err.statusCode = 502;
          throw err;
        }

        let info;
        try {
          info = JSON.parse(result.stdout);
        } catch {
          const err = new Error("Could not parse yt-dlp output");
          err.statusCode = 502;
          throw err;
        }

        if (info && info._type === "playlist") {
          info = (info.entries || [])[0] || info;
        }

        const tools = await this.checkTools();
        const data = normalizeFormats(info);
        data.ffmpeg = tools.ffmpeg;
        if (this.formatsCache.size >= 30) {
          this.formatsCache.delete(this.formatsCache.keys().next().value);
        }
        this.formatsCache.set(target, { data, at: Date.now() });
        return data;
      })().finally(() => {
        this.inFlightFormats.delete(target);
      });
      this.inFlightFormats.set(target, pending);
    }

    const data = await pending;
    this.emit("formats", { requestId, data });
    return data;
  }

  activeJobCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (
        job.state === "starting" ||
        job.state === "clipping" ||
        job.state === "downloading" ||
        job.state === "processing" ||
        job.state === "transcoding"
      ) {
        count += 1;
      }
    }
    return count;
  }

  jobStatus(job) {
    return {
      jobId: job.id,
      state: job.state,
      percent: Math.round(job.percent),
      speed: job.speed,
      eta: job.eta,
      stageLabel: job.stageLabel || "",
      filename: job.filename,
      filePath: job.filePath,
      error: job.error
    };
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  getJobStatus(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      const err = new Error("Unknown job");
      err.statusCode = 404;
      throw err;
    }
    return this.jobStatus(job);
  }

  runFfmpegAttempt({ job, args, durationSec, stageLabel, emitProgress }) {
    return new Promise((resolve) => {
      job.state = "transcoding";
      job.stageLabel = stageLabel;
      job.percent = 0;
      job.speed = "";
      job.eta = "";
      emitProgress(true);

      let child;
      try {
        child = spawn(this.ffmpeg, args, { windowsHide: true });
      } catch (err) {
        resolve({ code: -1, stderrTail: String((err && err.message) || err) });
        return;
      }

      job.child = child;
      let stderrBuffer = "";
      let stderrTail = "";
      let finished = false;

      const handleLine = (rawLine) => {
        if (job.state === "cancelled") return;
        const update = parseProgressUpdate(rawLine, {
          clipDurationSec: durationSec,
          stateOverride: "transcoding"
        });
        if (!update || update.kind !== "progress") return;
        if (update.percent !== null) job.percent = update.percent;
        job.speed = update.speed;
        job.eta = update.eta;
        job.state = "transcoding";
        emitProgress(false);
      };

      child.stderr.on("data", (data) => {
        const text = data.toString("utf8");
        stderrTail += text;
        if (stderrTail.length > 256 * 1024) stderrTail = stderrTail.slice(-128 * 1024);
        stderrBuffer += text;
        const lines = stderrBuffer.split(/\r?\n|\r/);
        stderrBuffer = lines.pop() || "";
        for (const rawLine of lines) handleLine(rawLine);
      });

      child.on("error", (err) => {
        if (finished) return;
        finished = true;
        resolve({ code: -1, stderrTail: String((err && err.message) || err) });
      });

      child.on("close", (code) => {
        if (finished) return;
        finished = true;
        if (stderrBuffer) handleLine(stderrBuffer);
        resolve({ code: typeof code === "number" ? code : -1, stderrTail });
      });
    });
  }

  async preparePremiereOutput({
    output,
    job,
    dir,
    tools,
    resolvedVcodec,
    resolvedAcodec,
    cleanKind,
    fallbackDurationSec,
    emitProgress
  }) {
    const probe = await probeMedia(this.ffprobe, output.full);
    if (job.state === "cancelled") {
      await fs.promises.unlink(output.full).catch(() => {});
      this.cleanupJobDir(job);
      return null;
    }

    const probedVideo = probe ? probe.videoCodec : "";
    const probedAudio = probe ? probe.audioCodec : "";
    const hasAudio = probe
      ? probe.hasAudio
      : cleanKind === "video" ||
        (cleanKind === "av" && Boolean(resolvedAcodec) && resolvedAcodec !== "none");
    const mediaDuration =
      probe && probe.duration && probe.duration > 0 ? probe.duration : fallbackDurationSec;
    const isMp4Ext = path.extname(output.name).toLowerCase() === ".mp4";

    let mode = "none";
    if (probedVideo) {
      if (isH264Codec(probedVideo)) {
        if ((!hasAudio || isAacCodec(probedAudio)) && isMp4Ext) {
          mode = "none";
        } else if (!hasAudio || isAacCodec(probedAudio)) {
          mode = "remux";
        } else {
          mode = "audio_only";
        }
      } else {
        mode = "full_transcode";
      }
    } else if (isNonH264Codec(resolvedVcodec)) {
      mode = "full_transcode";
    } else if (
      isH264Codec(resolvedVcodec) &&
      resolvedAcodec &&
      resolvedAcodec !== "none" &&
      !isAacCodec(resolvedAcodec)
    ) {
      mode = "audio_only";
    } else if (!isMp4Ext) {
      mode = "remux";
    }

    if (mode === "none") {
      return output;
    }

    if (!tools.ffmpeg) {
      throw new Error("ffmpeg is required for Premiere-Ready transcoding");
    }

    const cleanBase = output.name.replace(/\.raw(?=\.[^.]+$)/i, "").replace(/\.[^.]+$/, "");
    const finalPath = path.join(dir, `${cleanBase}.mp4`);
    let tempPath = output.full;

    if (path.resolve(tempPath) === path.resolve(finalPath)) {
      const extName = path.extname(output.name) || ".mp4";
      tempPath = path.join(dir, `${cleanBase}.raw${extName}`);
      await fs.promises.rename(output.full, tempPath);
    }

    const cleanupTemp = async () => {
      await fs.promises.unlink(tempPath).catch(() => {});
    };

    try {
      let result;
      if (mode === "remux") {
        result = await this.runFfmpegAttempt({
          job,
          args: ["-y", "-i", tempPath, "-c", "copy", "-movflags", "+faststart", finalPath],
          durationSec: mediaDuration,
          stageLabel: "Remuxing to MP4...",
          emitProgress
        });
      } else if (mode === "audio_only") {
        result = await this.runFfmpegAttempt({
          job,
          args: [
            "-y",
            "-i",
            tempPath,
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            finalPath
          ],
          durationSec: mediaDuration,
          stageLabel: "Converting audio to AAC...",
          emitProgress
        });
      } else {
        result = await this.runFfmpegAttempt({
          job,
          args: [
            "-y",
            "-i",
            tempPath,
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p5",
            "-cq",
            "19",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            finalPath
          ],
          durationSec: mediaDuration,
          stageLabel: "Transcoding to H.264 (NVENC)...",
          emitProgress
        });

        if (job.state === "cancelled") {
          await cleanupTemp();
          await fs.promises.unlink(finalPath).catch(() => {});
          this.cleanupJobDir(job);
          return null;
        }

        if (result.code !== 0) {
          await fs.promises.unlink(finalPath).catch(() => {});
          result = await this.runFfmpegAttempt({
            job,
            args: [
              "-y",
              "-i",
              tempPath,
              "-c:v",
              "libx264",
              "-preset",
              "fast",
              "-crf",
              "18",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-b:a",
              "192k",
              "-movflags",
              "+faststart",
              finalPath
            ],
            durationSec: mediaDuration,
            stageLabel: "Transcoding to H.264 (CPU)...",
            emitProgress
          });
        }
      }

      if (job.state === "cancelled") {
        await cleanupTemp();
        await fs.promises.unlink(finalPath).catch(() => {});
        this.cleanupJobDir(job);
        return null;
      }

      if (result.code !== 0) {
        await cleanupTemp();
        await fs.promises.unlink(finalPath).catch(() => {});
        const err = new Error(cleanError(result.stderrTail) || "FFmpeg transcoding failed");
        err.stderr = result.stderrTail;
        throw err;
      }

      const finalStat = await fs.promises.stat(finalPath);
      if (!finalStat || finalStat.size <= 0) {
        await cleanupTemp();
        throw new Error("Transcoding finished but output MP4 is empty");
      }

      await cleanupTemp();
      return {
        name: path.basename(finalPath),
        full: finalPath,
        size: finalStat.size
      };
    } catch (err) {
      await cleanupTemp();
      throw err;
    }
  }

  async startDownload({
    url: rawUrl,
    formatId,
    kind,
    ext,
    clip,
    duration,
    premiereReady = false,
    vcodec = "",
    acodec = "",
    requestId,
    saveToDownloads = true
  }) {
    const target = validateUrl(rawUrl);
    const cleanFormatId = String(formatId || "").trim();
    const cleanKind = ["video", "audio", "av"].includes(kind) ? kind : "video";
    const cleanExt = String(ext || "").trim().toLowerCase();
    const cleanClip = normalizeClip(clip);
    const isPremiereVideo = Boolean(premiereReady && cleanKind !== "audio");

    const cachedFormatsEntry = this.formatsCache.get(target)?.data;
    const matchedFormat =
      cleanFormatId && cachedFormatsEntry && Array.isArray(cachedFormatsEntry.formats)
        ? cachedFormatsEntry.formats.find((f) => f && f.id === cleanFormatId)
        : null;
    const resolvedVcodec = String(vcodec || (matchedFormat && matchedFormat.vcodec) || "").trim();
    const resolvedAcodec = String(acodec || (matchedFormat && matchedFormat.acodec) || "").trim();

    const cachedDuration = cachedFormatsEntry && cachedFormatsEntry.duration;
    const knownDuration =
      Number.isFinite(Number(duration)) && Number(duration) > 0
        ? Number(duration)
        : Number.isFinite(Number(cachedDuration)) && Number(cachedDuration) > 0
          ? Number(cachedDuration)
          : null;
    const clipDurationSec = clipDurationSeconds(cleanClip, knownDuration);
    const fallbackDurationSec = clipDurationSec || knownDuration || null;

    if (!target || (!cleanFormatId && !isPremiereVideo)) {
      const err = new Error("url and formatId are required");
      err.statusCode = 400;
      throw err;
    }

    const tools = await this.checkTools();
    if (!tools.ytdlp) {
      const err = new Error("yt-dlp was not found on PATH");
      err.statusCode = 503;
      throw err;
    }
    if (cleanClip && !tools.ffmpeg) {
      const err = new Error("ffmpeg is required for clip/trim downloads");
      err.statusCode = 503;
      throw err;
    }
    if (isPremiereVideo && isNonH264Codec(resolvedVcodec) && !tools.ffmpeg) {
      const err = new Error("ffmpeg is required for Premiere-Ready transcoding");
      err.statusCode = 503;
      throw err;
    }

    if (this.activeJobCount() >= this.maxActiveJobs) {
      const err = new Error(
        `Too many downloads in progress (${this.maxActiveJobs} max). Wait for one to finish.`
      );
      err.statusCode = 429;
      throw err;
    }

    const jobId = crypto.randomBytes(8).toString("hex");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-"));
    const job = {
      id: jobId,
      requestId,
      dir,
      saveToDownloads,
      state: "starting",
      percent: 0,
      speed: "",
      eta: "",
      stageLabel: "",
      filename: "",
      file: "",
      filePath: "",
      error: "",
      createdAt: Date.now(),
      servedAt: 0,
      lastProgressAt: 0,
      lastEmittedState: "",
      handoffServer: null,
      handoffTimer: null,
      child: null
    };
    this.jobs.set(jobId, job);

    const emitProgress = (force = false) => {
      const now = Date.now();
      const stateChanged = job.state !== job.lastEmittedState;
      if (!force && !stateChanged && now - job.lastProgressAt < PROGRESS_THROTTLE_MS) {
        return;
      }
      job.lastProgressAt = now;
      job.lastEmittedState = job.state;
      this.emit("progress", {
        requestId: job.requestId,
        jobId: job.id,
        state: job.state,
        percent: Math.round(job.percent),
        speed: job.speed,
        eta: job.eta,
        stageLabel: job.stageLabel || ""
      });
    };

    const rawIntermediate =
      isPremiereVideo &&
      (isNonH264Codec(resolvedVcodec) ||
        (isH264Codec(resolvedVcodec) &&
          Boolean(resolvedAcodec) &&
          resolvedAcodec !== "none" &&
          !isAacCodec(resolvedAcodec)));

    const runAttempt = (fallbackMkv) => {
      const args = buildDownloadArgs({
        target,
        formatId: cleanFormatId,
        kind: cleanKind,
        ext: cleanExt,
        dir,
        clip: cleanClip,
        fallbackMkv,
        premiereReady: isPremiereVideo,
        vcodec: resolvedVcodec,
        rawIntermediate
      });

      const child = spawn(this.ytdlp, args, { windowsHide: true });
      job.child = child;

      let stdoutBuffer = "";
      let stderrBuffer = "";
      let stderrTail = "";
      let inPostprocessing = false;

      const handleLine = (rawLine) => {
        if (job.state === "cancelled") return;
        const update = parseProgressUpdate(rawLine, {
          clipDurationSec,
          isClip: Boolean(cleanClip),
          inPostprocessing
        });
        if (!update) return;

        if (update.kind === "stage") {
          if (update.inPostprocessing) {
            inPostprocessing = true;
            job.speed = "";
            job.eta = "";
          }
          if (update.state === "processing" || job.state === "starting") {
            job.state = update.state;
            emitProgress(true);
          }
          return;
        }

        if (update.percent !== null) job.percent = update.percent;
        job.speed = update.speed;
        job.eta = update.eta;
        job.state = update.state;
        emitProgress(false);
      };

      child.stdout.on("data", (data) => {
        stdoutBuffer += data.toString("utf8");
        const lines = stdoutBuffer.split(/\r?\n|\r/);
        stdoutBuffer = lines.pop() || "";
        for (const rawLine of lines) handleLine(rawLine);
      });

      child.stderr.on("data", (data) => {
        const text = data.toString("utf8");
        stderrTail += text;
        if (stderrTail.length > 256 * 1024) stderrTail = stderrTail.slice(-128 * 1024);

        stderrBuffer += text;
        const lines = stderrBuffer.split(/\r?\n|\r/);
        stderrBuffer = lines.pop() || "";
        for (const rawLine of lines) handleLine(rawLine);
      });

      child.on("error", (err) => {
        if (job.state === "cancelled") return;
        job.state = "error";
        job.error = String(err.message || err);
        this.cleanupJobDir(job);
        this.emit("error", {
          requestId: job.requestId,
          jobId: job.id,
          state: "error",
          error: job.error,
          stderr: stderrTail
        });
      });

      child.on("close", async (code) => {
        if (job.state === "error" || job.state === "cancelled") return;
        if (stdoutBuffer) handleLine(stdoutBuffer);
        if (stderrBuffer) handleLine(stderrBuffer);

        if (code !== 0) {
          if (
            !fallbackMkv &&
            cleanKind === "video" &&
            /Postprocessing:|Conversion failed/i.test(stderrTail)
          ) {
            job.state = "processing";
            emitProgress(true);
            runAttempt(true);
            return;
          }

          job.state = "error";
          job.error = cleanError(stderrTail);
          this.cleanupJobDir(job);
          this.emit("error", {
            requestId: job.requestId,
            jobId: job.id,
            state: "error",
            error: job.error,
            stderr: stderrTail
          });
          return;
        }

        try {
          const files = fs
            .readdirSync(dir)
            .filter((name) => !/\.(part|ytdl|temp)$/i.test(name))
            .map((name) => {
              const full = path.join(dir, name);
              let size = 0;
              try {
                size = fs.statSync(full).size;
              } catch {}
              return { name, full, size };
            })
            .filter((entry) => entry.size > 0)
            .sort((a, b) => b.size - a.size);

          if (!files.length) {
            job.state = "error";
            job.error = "Download finished but no output file was found";
            this.cleanupJobDir(job);
            this.emit("error", {
              requestId: job.requestId,
              jobId: job.id,
              state: "error",
              error: job.error,
              stderr: stderrTail
            });
            return;
          }

          let output = files[0];
          if (isPremiereVideo) {
            output = await this.preparePremiereOutput({
              output,
              job,
              dir,
              tools,
              resolvedVcodec,
              resolvedAcodec,
              cleanKind,
              fallbackDurationSec,
              emitProgress
            });
            if (!output) return;
          }

          if (job.saveToDownloads) {
            const downloadsDir = await this.getDownloadsDir(true);
            const destPath = uniqueTargetPath(downloadsDir, output.name);
            await moveFile(output.full, destPath);
            job.file = destPath;
            job.filePath = destPath;
            job.filename = path.basename(destPath);
            this.cleanupJobDir(job);
          } else {
            job.file = output.full;
            job.filePath = output.full;
            job.filename = output.name;
          }

          job.percent = 100;
          job.speed = "";
          job.eta = "";
          job.stageLabel = "";
          job.state = "done";

          this.emit("done", {
            requestId: job.requestId,
            jobId: job.id,
            state: "done",
            percent: 100,
            filename: job.filename,
            filePath: job.filePath
          });
        } catch (err) {
          if (job.state === "cancelled") {
            this.cleanupJobDir(job);
            return;
          }
          job.state = "error";
          job.error = String(err.message || err);
          this.cleanupJobDir(job);
          this.emit("error", {
            requestId: job.requestId,
            jobId: job.id,
            state: "error",
            error: job.error,
            stderr: err.stderr || stderrTail
          });
        }
      });
    };

    runAttempt(false);
    return jobId;
  }

  async startAssetDownload({
    url: rawUrl,
    type,
    lang = "",
    auto = false,
    requestId,
    saveToDownloads = true
  }) {
    const target = validateUrl(rawUrl);
    if (!target) {
      const err = new Error("A valid YouTube URL is required");
      err.statusCode = 400;
      throw err;
    }
    const assetType = type === "thumbnail" || type === "subtitles" ? type : "";
    if (!assetType) {
      const err = new Error("type must be 'thumbnail' or 'subtitles'");
      err.statusCode = 400;
      throw err;
    }

    const cleanLang = String(lang || "").trim();
    if (assetType === "subtitles" && !/^[A-Za-z0-9_-]{1,24}$/.test(cleanLang)) {
      const err = new Error("A valid subtitle language code is required");
      err.statusCode = 400;
      throw err;
    }

    const tools = await this.checkTools();
    if (!tools.ytdlp) {
      const err = new Error("yt-dlp was not found on PATH");
      err.statusCode = 503;
      throw err;
    }

    if (this.activeJobCount() >= this.maxActiveJobs) {
      const err = new Error(
        `Too many downloads in progress (${this.maxActiveJobs} max). Wait for one to finish.`
      );
      err.statusCode = 429;
      throw err;
    }

    const jobId = crypto.randomBytes(8).toString("hex");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-"));
    const job = {
      id: jobId,
      requestId,
      dir,
      saveToDownloads,
      state: "downloading",
      percent: 0,
      speed: "",
      eta: "",
      stageLabel: assetType === "thumbnail" ? "Downloading thumbnail…" : "Downloading subtitles…",
      filename: "",
      file: "",
      filePath: "",
      error: "",
      createdAt: Date.now(),
      servedAt: 0,
      lastProgressAt: 0,
      lastEmittedState: "",
      handoffServer: null,
      handoffTimer: null,
      child: null
    };
    this.jobs.set(jobId, job);

    const outputTemplate = path.join(dir, "%(title).140s [%(id)s].%(ext)s");
    const args = [
      "--no-playlist",
      "--newline",
      "--no-warnings",
      "--no-mtime",
      "--skip-download"
    ];
    if (assetType === "thumbnail") {
      args.push("--write-thumbnail", "--convert-thumbnails", "jpg");
    } else {
      args.push(auto ? "--write-auto-sub" : "--write-sub", "--sub-lang", cleanLang, "--convert-subs", "srt");
    }
    args.push("-o", outputTemplate, target);

    process.nextTick(() => {
      if (job.state !== "downloading") return;
      this.emit("progress", {
        requestId: job.requestId,
        jobId: job.id,
        state: job.state,
        percent: 0,
        speed: "",
        eta: "",
        stageLabel: job.stageLabel
      });
    });

    const child = spawn(this.ytdlp, args, { windowsHide: true });
    job.child = child;
    let stderrTail = "";

    child.stderr.on("data", (data) => {
      stderrTail += data.toString("utf8");
      if (stderrTail.length > 256 * 1024) stderrTail = stderrTail.slice(-128 * 1024);
    });

    child.on("error", (err) => {
      if (job.state === "cancelled") return;
      job.state = "error";
      job.error = String(err.message || err);
      this.cleanupJobDir(job);
      this.emit("error", {
        requestId: job.requestId,
        jobId: job.id,
        state: "error",
        error: job.error,
        stderr: stderrTail
      });
    });

    child.on("close", async (code) => {
      if (job.state === "error" || job.state === "cancelled") return;
      if (code !== 0) {
        job.state = "error";
        job.error = cleanError(stderrTail);
        this.cleanupJobDir(job);
        this.emit("error", {
          requestId: job.requestId,
          jobId: job.id,
          state: "error",
          error: job.error,
          stderr: stderrTail
        });
        return;
      }

      try {
        const preferredExt = assetType === "thumbnail" ? /\.jpe?g$/i : /\.srt$/i;
        const files = fs
          .readdirSync(dir)
          .filter((name) => !/\.(part|ytdl|temp)$/i.test(name))
          .map((name) => {
            const full = path.join(dir, name);
            let size = 0;
            try {
              size = fs.statSync(full).size;
            } catch {}
            return { name, full, size, preferred: preferredExt.test(name) ? 1 : 0 };
          })
          .filter((entry) => entry.size > 0)
          .sort((a, b) => b.preferred - a.preferred || b.size - a.size);

        if (!files.length) {
          job.state = "error";
          job.error =
            assetType === "thumbnail"
              ? "No thumbnail was available for this video"
              : `No ${cleanLang} subtitles were available for this video`;
          this.cleanupJobDir(job);
          this.emit("error", {
            requestId: job.requestId,
            jobId: job.id,
            state: "error",
            error: job.error,
            stderr: stderrTail
          });
          return;
        }

        const output = files[0];
        if (job.saveToDownloads) {
          const downloadsDir = await this.getDownloadsDir(true);
          const destPath = uniqueTargetPath(downloadsDir, output.name);
          await moveFile(output.full, destPath);
          job.file = destPath;
          job.filePath = destPath;
          job.filename = path.basename(destPath);
          this.cleanupJobDir(job);
        } else {
          job.file = output.full;
          job.filePath = output.full;
          job.filename = output.name;
        }

        job.percent = 100;
        job.speed = "";
        job.eta = "";
        job.stageLabel = "";
        job.state = "done";

        this.emit("done", {
          requestId: job.requestId,
          jobId: job.id,
          state: "done",
          percent: 100,
          filename: job.filename,
          filePath: job.filePath
        });
      } catch (err) {
        if (job.state === "cancelled") {
          this.cleanupJobDir(job);
          return;
        }
        job.state = "error";
        job.error = String(err.message || err);
        this.cleanupJobDir(job);
        this.emit("error", {
          requestId: job.requestId,
          jobId: job.id,
          state: "error",
          error: job.error,
          stderr: stderrTail
        });
      }
    });

    return jobId;
  }

  closeJobHandoff(job) {
    if (!job) return;
    if (job.handoffTimer) {
      clearTimeout(job.handoffTimer);
      job.handoffTimer = null;
    }
    if (job.handoffServer) {
      try {
        if (typeof job.handoffServer.closeAllConnections === "function") {
          job.handoffServer.closeAllConnections();
        }
        job.handoffServer.close();
      } catch {}
      job.handoffServer = null;
    }
  }

  createFileHandoff(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== "done" || !job.file || !fs.existsSync(job.file)) {
      return Promise.reject(new Error("Completed file is not available"));
    }

    this.closeJobHandoff(job);

    const token = crypto.randomBytes(24).toString("hex");
    const routePath = `/file/${token}`;
    const ext = path.extname(job.filename).toLowerCase();
    const fallback = job.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
    const encoded = encodeURIComponent(job.filename);
    const stat = fs.statSync(job.file);

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const reqPath = String(req.url || "").split("?")[0];
        if (reqPath !== routePath) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405);
          res.end("Method not allowed");
          return;
        }

        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Content-Length": stat.size,
          "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
          "Cache-Control": "no-store",
          "Accept-Ranges": "none"
        });

        if (req.method === "HEAD") {
          res.end();
          return;
        }

        if (job.handoffTimer) {
          clearTimeout(job.handoffTimer);
          job.handoffTimer = null;
        }

        const stream = fs.createReadStream(job.file);
        stream.pipe(res);
        stream.on("error", () => {
          try {
            res.destroy();
          } catch {}
        });
        res.on("finish", () => {
          job.servedAt = Date.now();
          job.handoffTimer = setTimeout(() => {
            this.releaseJob(jobId);
          }, 20000);
          if (job.handoffTimer.unref) job.handoffTimer.unref();
        });
      });

      server.on("error", (err) => {
        this.closeJobHandoff(job);
        reject(err);
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr.port !== "number") {
          this.closeJobHandoff(job);
          reject(new Error("Could not bind ephemeral handoff server"));
          return;
        }
        job.handoffServer = server;
        job.handoffTimer = setTimeout(() => {
          this.releaseJob(jobId);
        }, 10 * 60 * 1000);
        if (job.handoffTimer.unref) job.handoffTimer.unref();

        resolve({
          handoffUrl: `http://127.0.0.1:${addr.port}${routePath}`,
          filename: job.filename
        });
      });
    });
  }

  async fallbackMoveToDownloads(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || !job.file || !fs.existsSync(job.file)) {
      throw new Error("Completed file is not available");
    }
    this.closeJobHandoff(job);
    const downloadsDir = await this.getDownloadsDir(true);
    const destPath = uniqueTargetPath(downloadsDir, job.filename);
    await moveFile(job.file, destPath);
    job.file = destPath;
    job.filePath = destPath;
    job.filename = path.basename(destPath);
    this.cleanupJobDir(job);
    return {
      filename: job.filename,
      filePath: job.filePath
    };
  }

  releaseJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { released: false };
    this.closeJobHandoff(job);
    if (!job.saveToDownloads) {
      this.cleanupJobDir(job);
    }
    this.jobs.delete(jobId);
    return { released: true };
  }

  cancelDownload(jobId, { requestId } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) {
      const err = new Error("Unknown job");
      err.statusCode = 404;
      throw err;
    }
    this.closeJobHandoff(job);
    if (job.state !== "done" && job.state !== "error" && job.state !== "cancelled") {
      job.state = "cancelled";
      job.error = "Cancelled";
      if (job.child) {
        killProcessTree(job.child);
      }
      this.cleanupJobDir(job);
      this.emit("cancelled", {
        requestId: requestId || job.requestId,
        jobId: job.id,
        state: "cancelled"
      });
    }
    return this.jobStatus(job);
  }

  async openFolder(filePath) {
    const downloadsDir = await this.getDownloadsDir();
    let targetFile = "";

    if (filePath && typeof filePath === "string") {
      const resolved = path.resolve(filePath);
      const rel = path.relative(path.resolve(downloadsDir), resolved);
      const insideDownloads = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      const matchesJob = [...this.jobs.values()].some((job) => job.filePath === resolved);
      if ((insideDownloads || matchesJob) && fs.existsSync(resolved)) {
        targetFile = resolved;
      }
    }

    if (process.platform === "win32") {
      const args = targetFile ? [`/select,${targetFile}`] : [downloadsDir];
      const child = spawn("explorer.exe", args, {
        detached: true,
        stdio: "ignore",
        windowsHide: false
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

  cleanupJobDir(job) {
    if (!job || !job.dir) return;
    try {
      fs.rmSync(job.dir, { recursive: true, force: true });
    } catch {}
  }

  cleanupExpiredJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      const finished =
        job.state === "done" || job.state === "error" || job.state === "cancelled";
      const age = now - job.createdAt;
      const expired = finished ? age > FINISHED_JOB_TTL : age > ACTIVE_JOB_TTL;
      const servedLongAgo = job.servedAt && now - job.servedAt > FINISHED_JOB_TTL;
      if (expired || servedLongAgo) {
        if (job.child && !finished) {
          killProcessTree(job.child);
        }
        this.cleanupJobDir(job);
        this.jobs.delete(id);
      }
    }
  }

  cleanupAll() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const job of this.jobs.values()) {
      this.closeJobHandoff(job);
      const active =
        job.state === "starting" ||
        job.state === "clipping" ||
        job.state === "downloading" ||
        job.state === "processing" ||
        job.state === "transcoding";
      if (active && job.child) {
        killProcessTree(job.child, true);
      }
      if (!job.saveToDownloads || active) {
        this.cleanupJobDir(job);
      }
    }
  }
}

module.exports = {
  Downloader,
  validateUrl,
  normalizeFormats,
  normalizeClip,
  buildDownloadArgs,
  clipDurationSeconds,
  parseProgressUpdate,
  cleanError,
  isH264Codec,
  isNonH264Codec,
  isAacCodec,
  probeMedia,
  MAX_ACTIVE_JOBS
};
