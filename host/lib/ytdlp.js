"use strict";

const path = require("path");
const { runCommand } = require("./process-manager");
const { cleanError, validateUrl } = require("./fs-utils");
const { isNonH264Codec } = require("./transcoder");

const FORMATS_CACHE_TTL = 5 * 60 * 1000;
const MAX_MESSAGE_BYTES = 950 * 1024;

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

function buildAssetArgs({ target, assetType, cleanLang, auto, dir }) {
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
  return args;
}

async function getYtDlpVersion(ytdlpPath) {
  const res = await runCommand(ytdlpPath, ["--version"], 15000);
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

async function updateYtDlp(ytdlpPath) {
  const res = await runCommand(ytdlpPath, ["-U"], 120000);
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`
    .replace(/\x1b\[[0-9;]*m/g, "")
    .trim();
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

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
    const verRes = await getYtDlpVersion(ytdlpPath);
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

async function fetchFormats({ ytdlpPath, rawUrl, formatsCache, inFlightFormats, checkTools }) {
  const target = validateUrl(rawUrl);
  if (!target) {
    const err = new Error("A valid YouTube URL is required");
    err.statusCode = 400;
    throw err;
  }

  const cached = formatsCache.get(target);
  if (cached && Date.now() - cached.at < FORMATS_CACHE_TTL) {
    return cached.data;
  }

  let pending = inFlightFormats.get(target);
  if (!pending) {
    pending = (async () => {
      const result = await runCommand(
        ytdlpPath,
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

      const tools = await checkTools();
      const data = normalizeFormats(info);
      data.ffmpeg = tools.ffmpeg;
      if (formatsCache.size >= 30) {
        formatsCache.delete(formatsCache.keys().next().value);
      }
      formatsCache.set(target, { data, at: Date.now() });
      return data;
    })().finally(() => {
      inFlightFormats.delete(target);
    });
    inFlightFormats.set(target, pending);
  }

  return pending;
}

module.exports = {
  FORMATS_CACHE_TTL,
  MAX_MESSAGE_BYTES,
  extractCaptionLanguages,
  normalizeFormats,
  selectorFor,
  mergeFormatFor,
  buildDownloadArgs,
  buildAssetArgs,
  getYtDlpVersion,
  updateYtDlp,
  fetchFormats
};
