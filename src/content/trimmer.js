(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});
  const state = YTDL.state;

  let clipDragState = null;
  let lastClipDragAt = 0;

  function formatHMS(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatInputTimestamp(seconds, duration) {
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    const useHours = (Number.isFinite(duration) && duration >= 3600) || sec >= 3600;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return useHours ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatDurationBadge(seconds) {
    const sec = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function parseTimestamp(raw, { allowInf = false } = {}) {
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return { empty: true, inf: false, seconds: null };
    if (allowInf && /^inf$/i.test(text)) return { empty: false, inf: true, seconds: null };

    if (/^\d+$/.test(text)) {
      const seconds = Number(text);
      if (!Number.isSafeInteger(seconds) || seconds < 0) return { error: true };
      return { empty: false, inf: false, seconds };
    }

    const parts = text.split(":");
    if (parts.length === 2 || parts.length === 3) {
      if (parts.some((p, i) => !/^\d{1,2}$/.test(p) && !(i === 0 && /^\d+$/.test(p)))) {
        return { error: true };
      }
      const nums = parts.map((p) => Number(p));
      let h = 0;
      let m = 0;
      let s = 0;
      if (parts.length === 2) {
        [m, s] = nums;
      } else {
        [h, m, s] = nums;
        if (m >= 60) return { error: true };
      }
      if (s >= 60) return { error: true };
      return { empty: false, inf: false, seconds: h * 3600 + m * 60 + s };
    }

    return { error: true };
  }

  function validateClipState() {
    if (!state.clip.enabled) {
      return { active: false, valid: true, error: null, errorField: null, badgeText: "", clip: null };
    }
    if (state.formats && state.formats.ffmpeg === false) {
      return {
        active: true,
        valid: false,
        error: "ffmpeg is required for clip/trim downloads.",
        errorField: null,
        badgeText: "",
        clip: null
      };
    }

    const startParsed = parseTimestamp(state.clip.start);
    if (startParsed.error) {
      return {
        active: true,
        valid: false,
        error: "Invalid start time (use SS, MM:SS, or HH:MM:SS)",
        errorField: "start",
        badgeText: "",
        clip: null
      };
    }

    const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
    if (endParsed.error) {
      return {
        active: true,
        valid: false,
        error: "Invalid end time (use SS, MM:SS, or HH:MM:SS)",
        errorField: "end",
        badgeText: "",
        clip: null
      };
    }

    const startSec = startParsed.empty ? 0 : startParsed.seconds;
    const endSec = endParsed.empty || endParsed.inf ? null : endParsed.seconds;
    const duration = YTDL.getVideoDuration();

    if (duration !== null) {
      if (!startParsed.empty && startSec > duration) {
        return {
          active: true,
          valid: false,
          error: `Start exceeds video duration (${formatInputTimestamp(duration, duration)})`,
          errorField: "start",
          badgeText: "",
          clip: null
        };
      }
      if (endSec !== null && endSec > duration) {
        return {
          active: true,
          valid: false,
          error: `End exceeds video duration (${formatInputTimestamp(duration, duration)})`,
          errorField: "end",
          badgeText: "",
          clip: null
        };
      }
    }

    if (endSec !== null && startSec >= endSec) {
      return {
        active: true,
        valid: false,
        error: "Start time must be before end time",
        errorField: "both",
        badgeText: "",
        clip: null
      };
    }

    if (endSec === null && duration !== null && startSec >= duration) {
      return {
        active: true,
        valid: false,
        error: "Start time must be before video end",
        errorField: "start",
        badgeText: "",
        clip: null
      };
    }

    let badgeText = "";
    let clipDuration = null;
    if (endSec !== null) {
      clipDuration = Math.max(0, endSec - startSec);
      badgeText = formatDurationBadge(clipDuration);
    } else if (duration !== null) {
      clipDuration = Math.max(0, duration - startSec);
      badgeText = formatDurationBadge(clipDuration);
    } else {
      badgeText = startSec === 0 ? "Full" : "To end";
    }

    return {
      active: true,
      valid: true,
      error: null,
      errorField: null,
      badgeText,
      clipDuration,
      videoDuration: duration,
      clip: {
        start: formatHMS(startSec),
        end: endSec === null ? "inf" : formatHMS(endSec),
        exactCuts: Boolean(state.clip.exactCuts)
      }
    };
  }

  function updateClipFromPointer(clientX) {
    if (!clipDragState) return;
    const duration = YTDL.getVideoDuration();
    if (!duration || duration <= 0) return;

    const rect = clipDragState.progressBar.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;

    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const maxSec = Math.max(1, Math.floor(duration));
    const targetSec = Math.round(ratio * duration);

    if (clipDragState.handle === "start") {
      const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
      const effectiveEnd =
        endParsed.empty || endParsed.inf || endParsed.error
          ? maxSec
          : Math.min(maxSec, endParsed.seconds);
      const upper = Math.max(0, effectiveEnd - 1);
      const clamped = Math.max(0, Math.min(upper, targetSec));
      state.clip.start = formatInputTimestamp(clamped, duration);
    } else {
      const startParsed = parseTimestamp(state.clip.start);
      const effectiveStart =
        startParsed.empty || startParsed.error ? 0 : Math.max(0, startParsed.seconds);
      const lower = Math.min(maxSec, effectiveStart + 1);
      const clamped = Math.max(lower, Math.min(maxSec, targetSec));
      state.clip.end = formatInputTimestamp(clamped, duration);
    }

    if (typeof YTDL.syncClipUI === "function") {
      YTDL.syncClipUI();
    }
  }

  function finishClipDrag(event) {
    if (!clipDragState) return;
    if (event && event.pointerId != null && clipDragState.pointerId !== event.pointerId) return;
    clipDragState.overlay.classList.remove("ytdl-yt-clip-dragging");
    clipDragState.handleEl.classList.remove("ytdl-yt-clip-handle-active");
    try {
      clipDragState.handleEl.releasePointerCapture(clipDragState.pointerId);
    } catch {}
    clipDragState = null;
    lastClipDragAt = Date.now();
  }

  function ensureProgressClipOverlay(progressBar) {
    let overlay = progressBar.querySelector(".ytdl-yt-clip-overlay");
    if (overlay) return overlay;

    overlay = document.createElement("div");
    overlay.className = "ytdl-yt-clip-overlay";
    overlay.innerHTML = `
      <div class="ytdl-yt-clip-range"></div>
      <div class="ytdl-yt-clip-handle" data-handle="start" role="slider" aria-label="Clip start handle" tabindex="-1">
        <span class="ytdl-yt-clip-tip"></span>
      </div>
      <div class="ytdl-yt-clip-handle" data-handle="end" role="slider" aria-label="Clip end handle" tabindex="-1">
        <span class="ytdl-yt-clip-tip"></span>
      </div>
    `;

    overlay.querySelectorAll(".ytdl-yt-clip-handle").forEach((handleEl) => {
      ["mousedown", "click", "dblclick"].forEach((evt) => {
        handleEl.addEventListener(evt, (event) => {
          event.preventDefault();
          event.stopPropagation();
        });
      });

      handleEl.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        event.preventDefault();
        event.stopPropagation();
        const bar = overlay.closest(".ytp-progress-bar");
        if (!bar) return;

        clipDragState = {
          handle: handleEl.dataset.handle,
          pointerId: event.pointerId,
          progressBar: bar,
          overlay,
          handleEl
        };
        overlay.classList.add("ytdl-yt-clip-dragging");
        handleEl.classList.add("ytdl-yt-clip-handle-active");
        try {
          handleEl.setPointerCapture(event.pointerId);
        } catch {}
        updateClipFromPointer(event.clientX);
      });
    });

    progressBar.appendChild(overlay);
    return overlay;
  }

  function syncProgressClipBar() {
    const player = document.querySelector("#movie_player");
    const existingOverlays = document.querySelectorAll(".ytdl-yt-clip-overlay");
    const duration = YTDL.getVideoDuration();
    const progressBar = player ? player.querySelector(".ytp-progress-bar") : null;
    const shouldShow =
      !YTDL.isShortsPage() &&
      Boolean(progressBar) &&
      Boolean(state.clip.enabled) &&
      YTDL.isWatchPage() &&
      !document.querySelector("ytd-miniplayer[active]") &&
      Boolean(player && !player.classList.contains("ad-showing")) &&
      Boolean(duration && duration > 0);

    if (!shouldShow) {
      existingOverlays.forEach((node) => node.remove());
      return;
    }

    const overlay = ensureProgressClipOverlay(progressBar);
    const rangeEl = overlay.querySelector(".ytdl-yt-clip-range");
    const startHandle = overlay.querySelector('.ytdl-yt-clip-handle[data-handle="start"]');
    const endHandle = overlay.querySelector('.ytdl-yt-clip-handle[data-handle="end"]');

    const startParsed = parseTimestamp(state.clip.start);
    const endParsed = parseTimestamp(state.clip.end, { allowInf: true });
    const validation = validateClipState();

    const rawStart = startParsed.empty ? 0 : startParsed.error ? 0 : startParsed.seconds;
    const rawEnd =
      endParsed.empty || endParsed.inf ? duration : endParsed.error ? duration : endParsed.seconds;

    const clampedStart = Math.max(0, Math.min(duration, rawStart));
    const clampedEnd = Math.max(0, Math.min(duration, rawEnd));

    const startPct = (clampedStart / duration) * 100;
    const endPct = (clampedEnd / duration) * 100;

    rangeEl.style.left = `${Math.min(startPct, endPct)}%`;
    rangeEl.style.width = `${Math.abs(endPct - startPct)}%`;

    startHandle.style.left = `${startPct}%`;
    startHandle.querySelector(".ytdl-yt-clip-tip").textContent = formatInputTimestamp(
      clampedStart,
      duration
    );

    endHandle.style.left = `${endPct}%`;
    endHandle.querySelector(".ytdl-yt-clip-tip").textContent = formatInputTimestamp(
      clampedEnd,
      duration
    );

    overlay.classList.toggle("ytdl-yt-clip-invalid", !validation.valid);
  }

  window.addEventListener("pointermove", (event) => {
    if (!clipDragState) return;
    if (event.pointerId != null && clipDragState.pointerId !== event.pointerId) return;
    updateClipFromPointer(event.clientX);
  });
  window.addEventListener("pointerup", (event) => {
    YTDL.releaseAllPressed();
    finishClipDrag(event);
  });
  window.addEventListener("pointercancel", (event) => {
    YTDL.releaseAllPressed();
    finishClipDrag(event);
  });

  YTDL.formatHMS = formatHMS;
  YTDL.formatInputTimestamp = formatInputTimestamp;
  YTDL.formatDurationBadge = formatDurationBadge;
  YTDL.parseTimestamp = parseTimestamp;
  YTDL.validateClipState = validateClipState;
  YTDL.finishClipDrag = finishClipDrag;
  YTDL.syncProgressClipBar = syncProgressClipBar;
  YTDL.getLastClipDragAt = () => lastClipDragAt;
})();
