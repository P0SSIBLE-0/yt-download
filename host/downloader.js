"use strict";

const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const { ProcessManager, killProcessTree, runCommand } = require("./lib/process-manager");
const {
  MIME_TYPES,
  validateUrl,
  cleanError,
  normalizeClip,
  clipDurationSeconds,
  uniqueTargetPath,
  moveFile,
  resolveDownloadsDir,
  openFolder: openFolderHelper,
  cleanupJobDir
} = require("./lib/fs-utils");
const {
  normalizeFormats,
  buildDownloadArgs,
  buildAssetArgs,
  getYtDlpVersion: getYtDlpVersionHelper,
  updateYtDlp: updateYtDlpHelper,
  fetchFormats: fetchFormatsHelper
} = require("./lib/ytdlp");
const {
  isH264Codec,
  isNonH264Codec,
  isAacCodec,
  resolveFfprobePath,
  probeMedia,
  parseProgressUpdate,
  preparePremiereOutput
} = require("./lib/transcoder");

const MAX_ACTIVE_JOBS = 3;
const ACTIVE_JOB_TTL = 6 * 60 * 60 * 1000;
const FINISHED_JOB_TTL = 6 * 60 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 150;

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
    this.processManager = new ProcessManager();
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

    const resolved = await resolveDownloadsDir();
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
    return getYtDlpVersionHelper(this.ytdlp);
  }

  async updateYtDlp() {
    this.toolInfo = null;
    return updateYtDlpHelper(this.ytdlp);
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
    const data = await fetchFormatsHelper({
      ytdlpPath: this.ytdlp,
      rawUrl,
      formatsCache: this.formatsCache,
      inFlightFormats: this.inFlightFormats,
      checkTools: () => this.checkTools()
    });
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

  _createJob({ requestId, dir, saveToDownloads, state = "starting", stageLabel = "" }) {
    const jobId = crypto.randomBytes(8).toString("hex");
    const job = {
      id: jobId,
      requestId,
      dir,
      saveToDownloads,
      state,
      percent: 0,
      speed: "",
      eta: "",
      stageLabel,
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
    return job;
  }

  _emitJobProgress(job, force = false) {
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
  }

  async _finalizeJobOutput(job, output) {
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
  }

  _failJob(job, errorMessage, stderrTail = "") {
    if (job.state === "cancelled") {
      this.cleanupJobDir(job);
      return;
    }
    job.state = "error";
    job.error = errorMessage;
    this.cleanupJobDir(job);
    this.emit("error", {
      requestId: job.requestId,
      jobId: job.id,
      state: "error",
      error: job.error,
      stderr: stderrTail
    });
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

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-"));
    const job = this._createJob({ requestId, dir, saveToDownloads });
    const emitProgress = (force = false) => this._emitJobProgress(job, force);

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
      this.processManager.register(job.requestId || job.id, child);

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
        this._failJob(job, String(err.message || err), stderrTail);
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

          this._failJob(job, cleanError(stderrTail), stderrTail);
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
            this._failJob(job, "Download finished but no output file was found", stderrTail);
            return;
          }

          let output = files[0];
          if (isPremiereVideo) {
            output = await preparePremiereOutput({
              ffmpegPath: this.ffmpeg,
              ffprobePath: this.ffprobe,
              output,
              job,
              dir,
              tools,
              resolvedVcodec,
              resolvedAcodec,
              cleanKind,
              fallbackDurationSec,
              emitProgress,
              cleanupJobDir: (j) => this.cleanupJobDir(j),
              processManager: this.processManager
            });
            if (!output) return;
          }

          await this._finalizeJobOutput(job, output);
        } catch (err) {
          this._failJob(job, String(err.message || err), err.stderr || stderrTail);
        }
      });
    };

    runAttempt(false);
    return job.id;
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

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-"));
    const job = this._createJob({
      requestId,
      dir,
      saveToDownloads,
      state: "downloading",
      stageLabel: assetType === "thumbnail" ? "Downloading thumbnail…" : "Downloading subtitles…"
    });

    const args = buildAssetArgs({ target, assetType, cleanLang, auto, dir });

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
    this.processManager.register(job.requestId || job.id, child);
    let stderrTail = "";

    child.stderr.on("data", (data) => {
      stderrTail += data.toString("utf8");
      if (stderrTail.length > 256 * 1024) stderrTail = stderrTail.slice(-128 * 1024);
    });

    child.on("error", (err) => {
      if (job.state === "cancelled") return;
      this._failJob(job, String(err.message || err), stderrTail);
    });

    child.on("close", async (code) => {
      if (job.state === "error" || job.state === "cancelled") return;
      if (code !== 0) {
        this._failJob(job, cleanError(stderrTail), stderrTail);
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
          const msg =
            assetType === "thumbnail"
              ? "No thumbnail was available for this video"
              : `No ${cleanLang} subtitles were available for this video`;
          this._failJob(job, msg, stderrTail);
          return;
        }

        await this._finalizeJobOutput(job, files[0]);
      } catch (err) {
        this._failJob(job, String(err.message || err), stderrTail);
      }
    });

    return job.id;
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
      this.processManager.cancel(job.requestId || job.id);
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
    return openFolderHelper({ filePath, downloadsDir, jobs: this.jobs });
  }

  cleanupJobDir(job) {
    cleanupJobDir(job);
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
    this.processManager.cleanupAll(true);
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
