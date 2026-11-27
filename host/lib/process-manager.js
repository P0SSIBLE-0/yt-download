"use strict";

const { spawn, execFileSync } = require("child_process");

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

class ProcessManager {
  constructor() {
    this.activeByRequestId = new Map();
    this.allChildren = new Set();
  }

  register(requestId, child) {
    if (!child) return;
    this.allChildren.add(child);
    const key = requestId || "__anonymous__";
    let set = this.activeByRequestId.get(key);
    if (!set) {
      set = new Set();
      this.activeByRequestId.set(key, set);
    }
    set.add(child);

    const cleanup = () => {
      this.allChildren.delete(child);
      const current = this.activeByRequestId.get(key);
      if (current) {
        current.delete(child);
        if (current.size === 0) this.activeByRequestId.delete(key);
      }
    };
    child.once("close", cleanup);
    child.once("error", cleanup);
  }

  cancel(requestId, { sync = false } = {}) {
    if (!requestId) return;
    const set = this.activeByRequestId.get(requestId);
    if (!set) return;
    for (const child of Array.from(set)) {
      killProcessTree(child, sync);
    }
    this.activeByRequestId.delete(requestId);
  }

  cleanupAll(sync = true) {
    for (const child of Array.from(this.allChildren)) {
      killProcessTree(child, sync);
    }
    this.allChildren.clear();
    this.activeByRequestId.clear();
  }
}

module.exports = {
  ProcessManager,
  killProcessTree,
  runCommand
};
