"use strict";

const fs = require("fs");
const path = require("path");
const { Downloader } = require("./downloader");

const LOG_FILE = path.join(__dirname, "native-host.log");
const MAX_LOG_BYTES = 512 * 1024;
const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

function writeLog(level, args) {
  const line = `[${new Date().toISOString()}] [${level}] ${args
    .map((item) => (item instanceof Error ? item.stack || item.message : String(item)))
    .join(" ")}\n`;
  try {
    process.stderr.write(line);
  } catch {}
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      const rotated = `${LOG_FILE}.1`;
      try {
        fs.unlinkSync(rotated);
      } catch {}
      fs.renameSync(LOG_FILE, rotated);
    }
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
}

// Guard stdout strictly for Chrome Native Messaging binary-framed packets
console.log = (...args) => writeLog("LOG", args);
console.info = (...args) => writeLog("INFO", args);
console.warn = (...args) => writeLog("WARN", args);
console.error = (...args) => writeLog("ERROR", args);

function sendNativeMessage(message) {
  let payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length > MAX_NATIVE_MESSAGE_BYTES) {
    writeLog("ERROR", [
      `Outgoing message (${payload.length} bytes) exceeds 1 MB Native Messaging limit; requestId=${message.requestId}`
    ]);
    payload = Buffer.from(
      JSON.stringify({
        requestId: message.requestId || null,
        type: "error",
        ok: false,
        error: "Response exceeded Chrome's 1 MB Native Messaging limit"
      }),
      "utf8"
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

const downloader = new Downloader();
downloader.checkTools().catch(() => {});

downloader.on("progress", (payload) => {
  sendNativeMessage({
    requestId: payload.requestId || null,
    type: "progress",
    jobId: payload.jobId,
    data: {
      jobId: payload.jobId,
      state: payload.state,
      percent: payload.percent,
      speed: payload.speed,
      eta: payload.eta,
      ...(payload.stageLabel ? { stageLabel: payload.stageLabel } : {})
    }
  });
});

downloader.on("done", async (payload) => {
  try {
    const handoff = await downloader.createFileHandoff(payload.jobId);
    sendNativeMessage({
      requestId: payload.requestId || null,
      type: "done",
      jobId: payload.jobId,
      data: {
        jobId: payload.jobId,
        state: "done",
        percent: 100,
        filename: handoff.filename,
        handoffUrl: handoff.handoffUrl
      }
    });
  } catch (err) {
    writeLog("WARN", ["Handoff creation failed, moving directly to Downloads:", err]);
    try {
      const moved = await downloader.fallbackMoveToDownloads(payload.jobId);
      sendNativeMessage({
        requestId: payload.requestId || null,
        type: "done",
        jobId: payload.jobId,
        data: {
          jobId: payload.jobId,
          state: "done",
          percent: 100,
          filename: moved.filename,
          filePath: moved.filePath
        }
      });
    } catch (moveErr) {
      sendNativeMessage({
        requestId: payload.requestId || null,
        type: "error",
        jobId: payload.jobId,
        ok: false,
        error: String((moveErr && moveErr.message) || moveErr)
      });
    }
  }
});

downloader.on("error", (payload) => {
  writeLog("ERROR", [
    `Job ${payload.jobId || "?"} failed: ${payload.error || "Download failed"}`,
    payload.stderr ? `\n${payload.stderr.slice(-2000)}` : ""
  ]);
  sendNativeMessage({
    requestId: payload.requestId || null,
    type: "error",
    jobId: payload.jobId,
    ok: false,
    error: payload.error || "Download failed"
  });
});

downloader.on("cancelled", (payload) => {
  sendNativeMessage({
    requestId: payload.requestId || null,
    type: "cancelled",
    jobId: payload.jobId,
    data: {
      jobId: payload.jobId,
      state: "cancelled"
    }
  });
});

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") {
    sendNativeMessage({ requestId: null, type: "error", ok: false, error: "Invalid message" });
    return;
  }

  const requestId = msg.requestId ?? null;
  const action = String(msg.action || "").trim();

  try {
    switch (action) {
      case "ping": {
        sendNativeMessage({
          requestId,
          type: "pong",
          ok: true,
          data: {
            service: "youtube-downloader-companion",
            pid: process.pid
          }
        });
        return;
      }

      case "health": {
        const data = await downloader.getHealth();
        sendNativeMessage({ requestId, type: "health", ok: true, data });
        return;
      }

      case "getYtDlpVersion": {
        const data = await downloader.getYtDlpVersion();
        sendNativeMessage({
          requestId,
          type: "getYtDlpVersion",
          ok: Boolean(data.ok),
          data,
          ...(data.ok ? {} : { error: data.message })
        });
        return;
      }

      case "updateYtDlp": {
        const data = await downloader.updateYtDlp();
        sendNativeMessage({
          requestId,
          type: "updateYtDlp",
          ok: Boolean(data.ok),
          message: data.message,
          data,
          ...(data.ok ? {} : { error: data.message })
        });
        return;
      }

      case "formats": {
        const data = await downloader.fetchFormats(msg.url, { requestId });
        sendNativeMessage({ requestId, type: "formats", ok: true, data });
        return;
      }

      case "download": {
        const jobId = await downloader.startDownload({
          url: msg.url,
          formatId: msg.formatId,
          kind: msg.kind,
          ext: msg.ext,
          clip: msg.clip,
          duration: msg.duration,
          premiereReady: Boolean(msg.premiereReady),
          vcodec: msg.vcodec,
          acodec: msg.acodec,
          requestId,
          saveToDownloads: false
        });
        sendNativeMessage({
          requestId,
          type: "started",
          ok: true,
          data: { jobId }
        });
        return;
      }

      case "downloadAsset": {
        const jobId = await downloader.startAssetDownload({
          url: msg.url,
          type: msg.type,
          lang: msg.lang,
          auto: Boolean(msg.auto),
          requestId,
          saveToDownloads: false
        });
        sendNativeMessage({
          requestId,
          type: "started",
          ok: true,
          data: { jobId }
        });
        return;
      }

      case "releaseJob": {
        const data = downloader.releaseJob(String(msg.jobId || ""));
        sendNativeMessage({ requestId, type: "releaseJob", ok: true, data });
        return;
      }

      case "fallbackSave": {
        const data = await downloader.fallbackMoveToDownloads(String(msg.jobId || ""));
        sendNativeMessage({ requestId, type: "fallbackSave", ok: true, data });
        return;
      }

      case "status": {
        const data = downloader.getJobStatus(String(msg.jobId || ""));
        sendNativeMessage({ requestId, type: "status", ok: true, data });
        return;
      }

      case "cancel": {
        const job = downloader.getJob(String(msg.jobId || ""));
        const downloadRequestId = job ? job.requestId : requestId;
        const data = downloader.cancelDownload(String(msg.jobId || ""), {
          requestId: downloadRequestId
        });
        if (downloadRequestId !== requestId) {
          sendNativeMessage({ requestId, type: "cancelled", ok: true, data });
        }
        return;
      }

      case "openFolder": {
        const data = await downloader.openFolder(msg.filePath);
        sendNativeMessage({ requestId, type: "openFolder", ok: true, data });
        return;
      }

      default:
        sendNativeMessage({
          requestId,
          type: "error",
          ok: false,
          error: `Unknown action: ${action || "(empty)"}`
        });
    }
  } catch (err) {
    sendNativeMessage({
      requestId,
      type: "error",
      ok: false,
      error: String((err && err.message) || err)
    });
  }
}

let inputBuffer = Buffer.alloc(0);
let shuttingDown = false;

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLog("INFO", [`Shutting down native host (${reason})`]);
  try {
    downloader.cleanupAll();
  } catch (err) {
    writeLog("ERROR", ["Cleanup failed:", err]);
  }
  process.exit(0);
}

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);

  while (inputBuffer.length >= 4) {
    const msgLength = inputBuffer.readUInt32LE(0);
    if (msgLength === 0 || msgLength > 64 * 1024 * 1024) {
      writeLog("ERROR", [`Invalid incoming message length: ${msgLength}`]);
      shutdown("invalid_frame_length");
      return;
    }

    if (inputBuffer.length < 4 + msgLength) {
      break;
    }

    const payloadBytes = inputBuffer.subarray(4, 4 + msgLength);
    inputBuffer = inputBuffer.subarray(4 + msgLength);

    let msg;
    try {
      msg = JSON.parse(payloadBytes.toString("utf8"));
    } catch (err) {
      writeLog("ERROR", ["Failed to parse incoming JSON:", err]);
      sendNativeMessage({
        requestId: null,
        type: "error",
        ok: false,
        error: "Invalid JSON payload"
      });
      continue;
    }

    handleMessage(msg).catch((err) => {
      writeLog("ERROR", ["Unhandled error in handleMessage:", err]);
    });
  }
});

process.stdin.on("end", () => shutdown("stdin_end"));
process.stdin.on("close", () => shutdown("stdin_close"));
process.stdin.on("error", (err) => {
  writeLog("ERROR", ["stdin error:", err]);
  shutdown("stdin_error");
});

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  writeLog("ERROR", ["uncaughtException:", err]);
  shutdown("uncaughtException");
});

writeLog("INFO", [`Native host started (pid=${process.pid})`]);
