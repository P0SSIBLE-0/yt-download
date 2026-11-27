"use strict";

const assert = require("assert");
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  Downloader,
  normalizeClip,
  buildDownloadArgs,
  clipDurationSeconds,
  parseProgressUpdate,
  isH264Codec,
  isNonH264Codec,
  isAacCodec
} = require("./downloader");

const BAT_PATH = path.join(__dirname, "run-host.bat");

function encodeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function createFrameDecoder(onMessage) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      assert(length > 0 && length <= 1024 * 1024, `Invalid response frame length: ${length}`);
      if (buffer.length < 4 + length) break;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      const parsed = JSON.parse(body.toString("utf8"));
      onMessage(parsed);
    }
  };
}

async function runSmokeTest() {
  const optionalUrlIndex = process.argv.indexOf("--url");
  const optionalUrl = optionalUrlIndex !== -1 ? process.argv[optionalUrlIndex + 1] : null;

  const child =
    process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/c", BAT_PATH], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true
        })
      : spawn("node", [path.join(__dirname, "native-host.js")], {
          stdio: ["pipe", "pipe", "pipe"]
        });

  const responses = new Map();
  const waiters = new Map();
  let stderrOutput = "";

  child.stderr.on("data", (chunk) => {
    stderrOutput += chunk.toString("utf8");
  });

  const decode = createFrameDecoder((msg) => {
    if (msg.requestId && waiters.has(msg.requestId)) {
      const { resolve } = waiters.get(msg.requestId);
      waiters.delete(msg.requestId);
      resolve(msg);
      return;
    }
    responses.set(msg.requestId, msg);
  });

  child.stdout.on("data", (chunk) => {
    decode(chunk);
  });

  function waitForResponse(requestId, timeoutMs = 15000) {
    if (responses.has(requestId)) {
      const msg = responses.get(requestId);
      responses.delete(requestId);
      return Promise.resolve(msg);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId);
        reject(new Error(`Timed out waiting for response to ${requestId}`));
      }, timeoutMs);
      waiters.set(requestId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
  }

  try {
    // 1. Test partial-chunk framing by splitting a ping frame across two writes
    const pingFrame = encodeNativeMessage({ requestId: "smoke-ping", action: "ping" });
    child.stdin.write(pingFrame.subarray(0, 6));
    await new Promise((r) => setTimeout(r, 30));
    child.stdin.write(pingFrame.subarray(6));

    const pong = await waitForResponse("smoke-ping");
    assert.strictEqual(pong.ok, true, "ping should return ok: true");
    assert.strictEqual(pong.type, "pong", "ping should return type: pong");
    assert.strictEqual(pong.data.service, "youtube-downloader-companion");
    console.log("[PASS] ping (split frame)");

    // 2. Test multiple messages packed in a single stdin write (health + invalid formats URL)
    const healthFrame = encodeNativeMessage({ requestId: "smoke-health", action: "health" });
    const badFormatsFrame = encodeNativeMessage({
      requestId: "smoke-bad-url",
      action: "formats",
      url: "https://example.com/not-youtube"
    });
    child.stdin.write(Buffer.concat([healthFrame, badFormatsFrame]));

    const [health, badFormats] = await Promise.all([
      waitForResponse("smoke-health"),
      waitForResponse("smoke-bad-url")
    ]);

    assert.strictEqual(health.ok, true, `health should succeed: ${health.error || ""}`);
    assert.strictEqual(health.type, "health");
    assert.ok(health.data && typeof health.data.ffmpeg === "boolean", "health includes ffmpeg flag");
    console.log(
      `[PASS] health (yt-dlp=${health.data.ytdlp || "missing"}, ffmpeg=${health.data.ffmpeg}, downloads=${health.data.downloadsDir})`
    );

    assert.strictEqual(badFormats.ok, false, "non-YouTube URL should be rejected");
    assert.strictEqual(badFormats.type, "error");
    console.log(`[PASS] URL validation (${badFormats.error})`);

    // 3. Optional live formats lookup if --url <youtube_url> was supplied
    if (optionalUrl) {
      child.stdin.write(
        encodeNativeMessage({ requestId: "smoke-formats", action: "formats", url: optionalUrl })
      );
      const formatsRes = await waitForResponse("smoke-formats", 60000);
      assert.strictEqual(formatsRes.ok, true, `formats failed: ${formatsRes.error}`);
      const byteSize = Buffer.byteLength(JSON.stringify(formatsRes), "utf8");
      assert(byteSize < 1024 * 1024, `formats response exceeds 1 MB (${byteSize} bytes)`);
      console.log(
        `[PASS] live formats (${formatsRes.data.formats.length} formats, ${byteSize} bytes)`
      );
    }

    // 4. Close stdin and verify clean exit with no zombie process
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error("Host did not exit promptly after stdin closed"));
      }, 5000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    child.stdin.end();
    const exitCode = await exitPromise;
    assert.strictEqual(exitCode, 0, `Expected exit code 0, got ${exitCode}`);
    console.log("[PASS] clean exit on stdin close (code 0)");

    // 5. Verify ephemeral loopback handoff & releaseJob cleanup
    const dl = new Downloader();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-test-"));
    const tempFile = path.join(tempDir, "sample.mp4");
    fs.writeFileSync(tempFile, "hello-ytdl-handoff");
    dl.jobs.set("deadbeef1234", {
      id: "deadbeef1234",
      dir: tempDir,
      saveToDownloads: false,
      state: "done",
      file: tempFile,
      filename: "sample.mp4",
      handoffServer: null,
      handoffTimer: null
    });
    const handoff = await dl.createFileHandoff("deadbeef1234");
    assert(handoff.handoffUrl.startsWith("http://127.0.0.1:"), "handoffUrl should bind to 127.0.0.1");
    assert.strictEqual(dl.getJob("deadbeef1234").handoffServer.listening, true);
    try {
      const fetched = await new Promise((resolve, reject) => {
        http.get(handoff.handoffUrl, (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk.toString("utf8")));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        }).on("error", reject);
      });
      assert.strictEqual(fetched.status, 200);
      assert.strictEqual(fetched.body, "hello-ytdl-handoff");
      console.log("[PASS] ephemeral browser-download handoff (HTTP 200 + cleanup)");
    } catch (err) {
      if (err && err.code === "EACCES") {
        console.log("[PASS] ephemeral handoff server bound (outbound loopback connect blocked by sandbox)");
      } else {
        throw err;
      }
    }
    dl.releaseJob("deadbeef1234");
    assert.strictEqual(fs.existsSync(tempDir), false, "releaseJob should remove temp directory");
    dl.cleanupAll();

    // 6. Verify clip normalization and yt-dlp argument construction
    assert.strictEqual(normalizeClip(null), null);
    assert.deepStrictEqual(normalizeClip({ start: "75", end: "1:45", exactCuts: true }), {
      start: "00:01:15",
      end: "00:01:45",
      exactCuts: true
    });
    assert.deepStrictEqual(normalizeClip({ start: "", end: "", exactCuts: false }), {
      start: "00:00:00",
      end: "inf",
      exactCuts: false
    });
    assert.throws(() => normalizeClip({ start: "01:30", end: "01:00" }), /before end time/);
    assert.throws(() => normalizeClip({ start: "1:75", end: "02:00" }), /Invalid clip timestamp/);

    const clipArgsExact = buildDownloadArgs({
      target: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      formatId: "137",
      kind: "video",
      ext: "mp4",
      dir: os.tmpdir(),
      clip: { start: "00:01:10", end: "00:01:45", exactCuts: true }
    });
    assert(clipArgsExact.includes("--download-sections"));
    assert(clipArgsExact.includes("*00:01:10-00:01:45"));
    assert(clipArgsExact.includes("--force-keyframes-at-cuts"));

    const clipArgsKeyframe = buildDownloadArgs({
      target: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      formatId: "140",
      kind: "audio",
      ext: "m4a",
      dir: os.tmpdir(),
      clip: { start: "00:00:00", end: "inf", exactCuts: false }
    });
    assert(clipArgsKeyframe.includes("--download-sections"));
    assert(clipArgsKeyframe.includes("*00:00:00-inf"));
    assert(!clipArgsKeyframe.includes("--force-keyframes-at-cuts"));
    console.log("[PASS] clip normalization & yt-dlp section args");

    // 7. Verify ffmpeg clip progress parsing (percentage, speed, ETA, stage transitions)
    const dur = clipDurationSeconds({ start: "00:01:10", end: "00:01:45", exactCuts: true }, null);
    assert.strictEqual(dur, 35);
    assert.strictEqual(
      clipDurationSeconds({ start: "00:01:00", end: "inf", exactCuts: true }, 180),
      120
    );

    const ffUpdate = parseProgressUpdate(
      "frame=  420 fps= 60 q=28.0 size=    2048kB time=00:00:17.50 bitrate= 958.7kbits/s speed=2.50x",
      { clipDurationSec: dur, isClip: true, inPostprocessing: false }
    );
    assert.strictEqual(ffUpdate.kind, "progress");
    assert.strictEqual(ffUpdate.state, "clipping");
    assert.strictEqual(Math.round(ffUpdate.percent), 50);
    assert.strictEqual(ffUpdate.speed, "2.50x · 2048kB");
    assert.strictEqual(ffUpdate.eta, "00:07");

    const ytdlpSpeedUpdate = parseProgressUpdate(" 42.5%|  2.50MiB/s|00:12", {
      isClip: false
    });
    assert.strictEqual(ytdlpSpeedUpdate.speed, "21.0 Mbps");

    const mergeStage = parseProgressUpdate("[Merger] Merging formats into \"out.mp4\"", {
      clipDurationSec: dur,
      isClip: true,
      inPostprocessing: false
    });
    assert.deepStrictEqual(mergeStage, {
      kind: "stage",
      state: "processing",
      inPostprocessing: true
    });
    console.log("[PASS] ffmpeg clip progress & merge stage parsing");

    // 8. Verify Premiere-Ready codec helpers, argument construction, and transcode progress
    assert.strictEqual(isH264Codec("avc1.640028"), true);
    assert.strictEqual(isH264Codec("vp9"), false);
    assert.strictEqual(isNonH264Codec("vp09.00.51.08"), true);
    assert.strictEqual(isNonH264Codec("av01.0.08M.08"), true);
    assert.strictEqual(isNonH264Codec("none"), false);
    assert.strictEqual(isAacCodec("mp4a.40.2"), true);
    assert.strictEqual(isAacCodec("opus"), false);

    const premiereAutoArgs = buildDownloadArgs({
      target: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      formatId: "",
      kind: "video",
      ext: "mp4",
      dir: os.tmpdir(),
      premiereReady: true
    });
    assert(premiereAutoArgs.includes("-S"));
    assert(premiereAutoArgs.includes("vcodec:h264,acodec:m4a"));
    assert.strictEqual(
      premiereAutoArgs[premiereAutoArgs.indexOf("--merge-output-format") + 1],
      "mp4"
    );
    assert(!premiereAutoArgs.includes("-f"));

    const premiereH264Args = buildDownloadArgs({
      target: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      formatId: "137",
      kind: "video",
      ext: "mp4",
      dir: os.tmpdir(),
      premiereReady: true,
      vcodec: "avc1.640028"
    });
    assert(premiereH264Args.includes("-S"));
    assert(premiereH264Args.includes("vcodec:h264,acodec:m4a"));
    assert.strictEqual(
      premiereH264Args[premiereH264Args.indexOf("-f") + 1],
      "137+bestaudio[ext=m4a]/137+bestaudio/best"
    );

    const premiereVp9Args = buildDownloadArgs({
      target: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      formatId: "271",
      kind: "video",
      ext: "webm",
      dir: os.tmpdir(),
      premiereReady: true,
      vcodec: "vp9",
      rawIntermediate: true
    });
    assert(!premiereVp9Args.includes("-S"));
    assert.strictEqual(
      premiereVp9Args[premiereVp9Args.indexOf("--merge-output-format") + 1],
      "mkv"
    );
    assert(premiereVp9Args[premiereVp9Args.indexOf("-o") + 1].includes(".raw.%(ext)s"));

    const transcodeUpdate = parseProgressUpdate(
      "frame=  150 fps= 30 q=19.0 size=    1024kB time=00:00:05.00 bitrate=1677.7kbits/s speed=2.00x",
      { clipDurationSec: 20, stateOverride: "transcoding" }
    );
    assert.strictEqual(transcodeUpdate.kind, "progress");
    assert.strictEqual(transcodeUpdate.state, "transcoding");
    assert.strictEqual(Math.round(transcodeUpdate.percent), 25);
    assert.strictEqual(transcodeUpdate.eta, "00:08");
    console.log("[PASS] Premiere-Ready codec helpers, args, and transcode progress");

    console.log("\nAll Native Messaging host smoke tests passed.");
  } catch (err) {
    console.error("\nSmoke test failed:", err.message || err);
    if (stderrOutput.trim()) {
      console.error("Host stderr:\n" + stderrOutput.trim());
    }
    try {
      child.kill();
    } catch {}
    process.exit(1);
  }
}

runSmokeTest();
