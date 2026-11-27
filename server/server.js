"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { Downloader, MAX_ACTIVE_JOBS } = require("../host/downloader");

const PORT = Number(process.env.PORT) || 8765;
const HOST = process.env.HOST || "127.0.0.1";

const downloader = new Downloader({ maxActiveJobs: MAX_ACTIVE_JOBS });

const MIME = {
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
  ".wav": "audio/wav"
};

function setCors(req, res) {
  const origin = req.headers.origin || "";
  const allowed =
    !origin ||
    origin === "null" ||
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://");
  if (origin && allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  } else if (!origin) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  return allowed;
}

function sendJson(req, res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function serveJobFile(req, res, job) {
  if (job.state !== "done" || !job.file) {
    sendJson(req, res, 409, { error: "File is not ready" });
    return;
  }

  let stat;
  try {
    stat = fs.statSync(job.file);
  } catch {
    sendJson(req, res, 404, { error: "File is no longer available" });
    return;
  }

  const ext = path.extname(job.filename).toLowerCase();
  const fallback = job.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const encoded = encodeURIComponent(job.filename);

  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": stat.size,
    "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    "Cache-Control": "no-store",
    "Accept-Ranges": "none"
  });

  if (req.method === "HEAD") {
    res.end();
    return;
  }

  job.servedAt = Date.now();
  const stream = fs.createReadStream(job.file);
  stream.pipe(res);
  stream.on("error", () => {
    try {
      res.destroy();
    } catch {}
  });
}

const server = http.createServer(async (req, res) => {
  const allowed = setCors(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (!allowed) {
    sendJson(req, res, 403, { error: "Origin not allowed" });
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  } catch {
    sendJson(req, res, 400, { error: "Bad request" });
    return;
  }

  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  try {
    if (pathname === "/" || pathname === "/api/health") {
      const health = await downloader.getHealth();
      sendJson(req, res, 200, health);
      return;
    }

    if (pathname === "/api/formats" && req.method === "POST") {
      const body = await readBody(req);
      const data = await downloader.fetchFormats(body.url);
      sendJson(req, res, 200, data);
      return;
    }

    if (pathname === "/api/download" && req.method === "POST") {
      const body = await readBody(req);
      const jobId = await downloader.startDownload({
        url: body.url,
        formatId: body.formatId,
        kind: body.kind,
        ext: body.ext,
        clip: body.clip,
        duration: body.duration,
        premiereReady: Boolean(body.premiereReady),
        vcodec: body.vcodec,
        acodec: body.acodec,
        saveToDownloads: false
      });
      sendJson(req, res, 200, { jobId });
      return;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)(?:\/(file|cancel))?$/i);
    if (jobMatch) {
      const job = downloader.getJob(jobMatch[1]);
      if (!job) {
        sendJson(req, res, 404, { error: "Unknown job" });
        return;
      }
      const action = jobMatch[2];
      if (action === "file") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(req, res, 405, { error: "Method not allowed" });
          return;
        }
        serveJobFile(req, res, job);
        return;
      }
      if (action === "cancel") {
        if (req.method !== "POST") {
          sendJson(req, res, 405, { error: "Method not allowed" });
          return;
        }
        sendJson(req, res, 200, downloader.cancelDownload(job.id));
        return;
      }
      if (req.method !== "GET") {
        sendJson(req, res, 405, { error: "Method not allowed" });
        return;
      }
      sendJson(req, res, 200, downloader.jobStatus(job));
      return;
    }

    sendJson(req, res, 404, { error: "Not found" });
  } catch (err) {
    const message = String((err && err.message) || err);
    const status = err.statusCode || (/Invalid JSON body|too large/i.test(message) ? 400 : 500);
    sendJson(req, res, status, { error: message });
  }
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error("");
    console.error(`  Port ${PORT} is already in use.`);
    console.error("  Another copy of the companion may already be running.");
    console.error("");
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, async () => {
  const tools = await downloader.checkTools();
  console.log("");
  console.log("  YouTube Downloader companion (HTTP fallback)");
  console.log(`  Listening on http://${HOST}:${PORT}`);
  console.log(`  yt-dlp : ${tools.ytdlp || "NOT FOUND"}`);
  console.log(`  ffmpeg : ${tools.ffmpeg ? "found" : "NOT FOUND (merging disabled)"}`);
  console.log("");
});
