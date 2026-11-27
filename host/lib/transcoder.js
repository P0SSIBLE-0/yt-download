"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { runCommand } = require("./process-manager");
const { cleanError, formatEta } = require("./fs-utils");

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

function formatSpeedBps(rawSpeed) {
  const text = String(rawSpeed || "").trim();
  if (!text || /^N\/A$|^Unknown$/i.test(text)) return "";

  const byteSpeedMatch = text.match(/^([\d.]+)\s*(B|kB|KiB|MB|MiB|GB|GiB)\/s$/i);
  if (byteSpeedMatch) {
    const num = parseFloat(byteSpeedMatch[1]);
    if (!Number.isFinite(num) || num < 0) return text;
    const unit = byteSpeedMatch[2].toLowerCase();
    const mult =
      unit === "b"
        ? 1
        : unit === "kib"
          ? 1024
          : unit === "kb"
            ? 1000
            : unit === "mib"
              ? 1024 * 1024
              : unit === "mb"
                ? 1000 * 1000
                : unit === "gib"
                  ? 1024 * 1024 * 1024
                  : 1000 * 1000 * 1000;
    const bps = num * mult * 8;
    if (bps < 1000) return `${Math.round(bps)} bps`;
    if (bps < 1e6) {
      const kbps = bps / 1000;
      return `${kbps >= 100 ? Math.round(kbps) : kbps.toFixed(1)} kbps`;
    }
    if (bps < 1e9) {
      const mbps = bps / 1e6;
      return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
    }
    return `${(bps / 1e9).toFixed(2)} Gbps`;
  }

  const bitSpeedMatch = text.match(/^([\d.]+)\s*(k|M|G)?bits\/s$/i);
  if (bitSpeedMatch) {
    const num = parseFloat(bitSpeedMatch[1]);
    if (!Number.isFinite(num) || num < 0) return text;
    const prefix = (bitSpeedMatch[2] || "").toLowerCase();
    const bps =
      prefix === "g" ? num * 1e9 : prefix === "m" ? num * 1e6 : prefix === "k" ? num * 1000 : num;
    if (bps < 1000) return `${Math.round(bps)} bps`;
    if (bps < 1e6) {
      const kbps = bps / 1000;
      return `${kbps >= 100 ? Math.round(kbps) : kbps.toFixed(1)} kbps`;
    }
    if (bps < 1e9) {
      const mbps = bps / 1e6;
      return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
    }
    return `${(bps / 1e9).toFixed(2)} Gbps`;
  }

  return text;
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
    const speed = formatSpeedBps(templateMatch[2]);
    const eta = String(templateMatch[3] || "").trim();
    return {
      kind: "progress",
      state: isClip ? "clipping" : "downloading",
      percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null,
      speed,
      eta: /^N\/A$|^Unknown$|^$/i.test(eta) ? "" : eta
    };
  }

  const dlMatch = text.match(
    /^\[download\]\s+([\d.]+)%(?:\s+of\s+[^\s]+)?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/i
  );
  if (dlMatch) {
    const percent = parseFloat(dlMatch[1]);
    const speed = formatSpeedBps(dlMatch[2]);
    const eta = String(dlMatch[3] || "").trim();
    return {
      kind: "progress",
      state: isClip ? "clipping" : "downloading",
      percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null,
      speed,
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
      speedParts.push(formatSpeedBps(bitrateMatch[1]));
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

function runFfmpegAttempt({ ffmpegPath, job, args, durationSec, stageLabel, emitProgress, processManager }) {
  return new Promise((resolve) => {
    job.state = "transcoding";
    job.stageLabel = stageLabel;
    job.percent = 0;
    job.speed = "";
    job.eta = "";
    emitProgress(true);

    let child;
    try {
      child = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stderrTail: String((err && err.message) || err) });
      return;
    }

    job.child = child;
    if (processManager) processManager.register(job.requestId || job.id, child);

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

async function preparePremiereOutput({
  ffmpegPath,
  ffprobePath,
  output,
  job,
  dir,
  tools,
  resolvedVcodec,
  resolvedAcodec,
  cleanKind,
  fallbackDurationSec,
  emitProgress,
  cleanupJobDir,
  processManager
}) {
  const probe = await probeMedia(ffprobePath, output.full);
  if (job.state === "cancelled") {
    await fs.promises.unlink(output.full).catch(() => {});
    cleanupJobDir(job);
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
      result = await runFfmpegAttempt({
        ffmpegPath,
        job,
        args: ["-y", "-i", tempPath, "-c", "copy", "-movflags", "+faststart", finalPath],
        durationSec: mediaDuration,
        stageLabel: "Remuxing to MP4...",
        emitProgress,
        processManager
      });
    } else if (mode === "audio_only") {
      result = await runFfmpegAttempt({
        ffmpegPath,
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
        emitProgress,
        processManager
      });
    } else {
      result = await runFfmpegAttempt({
        ffmpegPath,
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
        emitProgress,
        processManager
      });

      if (job.state === "cancelled") {
        await fs.promises.unlink(finalPath).catch(() => {});
        cleanupJobDir(job);
        return null;
      }

      if (result.code !== 0) {
        await fs.promises.unlink(finalPath).catch(() => {});
        result = await runFfmpegAttempt({
          ffmpegPath,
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
          emitProgress,
          processManager
        });
      }
    }

    if (job.state === "cancelled") {
      await fs.promises.unlink(finalPath).catch(() => {});
      cleanupJobDir(job);
      return null;
    }

    if (result.code !== 0) {
      await fs.promises.unlink(finalPath).catch(() => {});
      const err = new Error(cleanError(result.stderrTail) || "FFmpeg transcoding failed");
      err.stderr = result.stderrTail;
      throw err;
    }

    const finalStat = await fs.promises.stat(finalPath);
    if (!finalStat || finalStat.size <= 0) {
      throw new Error("Transcoding finished but output MP4 is empty");
    }

    return {
      name: path.basename(finalPath),
      full: finalPath,
      size: finalStat.size
    };
  } finally {
    await cleanupTemp();
  }
}

module.exports = {
  isH264Codec,
  isNonH264Codec,
  isAacCodec,
  resolveFfprobePath,
  probeMedia,
  parseProgressUpdate,
  runFfmpegAttempt,
  preparePremiereOutput
};
