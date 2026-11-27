(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});
  const state = YTDL.state;

  let shortsObserver = null;
  let ensureIntervalId = null;
  let shortsSyncQueued = false;
  let listenersAttached = false;

  function updateButtonBusy() {
    const busy = Boolean(state.loading || (state.job && state.job.active));
    document.querySelectorAll(".ytdl-button, .ytdl-shorts-btn").forEach((button) => {
      button.classList.toggle("ytdl-busy", busy);
    });
  }

  function ensureShortsButton() {
    document.querySelectorAll(".ytdl-yt-clip-overlay").forEach((node) => node.remove());
    const actionsBar = YTDL.getShortsActionsBar();
    if (!actionsBar) return;

    if (!actionsBar.querySelector(".ytdl-shorts-action")) {
      const wrap = document.createElement("div");
      wrap.className = "ytdl-shorts-action";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ytdl-shorts-btn";
      btn.title = "Download";
      btn.setAttribute("aria-label", "Download");
      btn.innerHTML = YTDL.icons.DOWNLOAD;
      btn.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        YTDL.pressDown(btn);
      });
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        YTDL.togglePanel();
      });

      const label = document.createElement("span");
      label.className = "ytdl-shorts-label";
      label.textContent = "Download";

      wrap.appendChild(btn);
      wrap.appendChild(label);
      actionsBar.appendChild(wrap);
    }

    updateButtonBusy();
  }

  function ensureButton() {
    if (state.panel && !state.panel.isConnected) {
      if (state.panel._resizeObserver) {
        state.panel._resizeObserver.disconnect();
      }
      state.panel = null;
      state.open = false;
    }
    if (!YTDL.isVideoPage()) {
      document
        .querySelectorAll(".ytdl-button, .ytdl-shorts-action, .ytdl-yt-clip-overlay")
        .forEach((node) => node.remove());
      return;
    }
    if (document.querySelector("ytd-miniplayer[active]")) {
      document
        .querySelectorAll(".ytdl-button, .ytdl-shorts-action, .ytdl-yt-clip-overlay")
        .forEach((node) => node.remove());
      if (state.open) YTDL.closePanel();
      return;
    }
    const activeId = YTDL.currentVideoId();
    if (activeId && state.videoId !== activeId) {
      onNavigate();
      return;
    }

    if (YTDL.isShortsPage()) {
      ensureShortsButton();
      return;
    }

    YTDL.syncProgressClipBar();
    const controls = document.querySelector("#movie_player .ytp-right-controls");
    if (!controls) return;
    if (controls.querySelector(".ytdl-button")) return;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "ytp-button ytdl-button";
    button.title = "Download";
    button.setAttribute("aria-label", "Download");
    button.innerHTML = YTDL.icons.DOWNLOAD;
    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      YTDL.pressDown(button);
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      YTDL.togglePanel();
    });

    const settings = controls.querySelector(".ytp-settings-button");
    if (settings && settings.parentElement) {
      settings.parentElement.insertBefore(button, settings);
    } else {
      const right = controls.querySelector(".ytp-right-controls-right");
      (right || controls).appendChild(button);
    }
    updateButtonBusy();
  }

  function onNavigate() {
    const videoId = YTDL.currentVideoId();
    if (videoId === state.videoId) {
      ensureButton();
      YTDL.scheduleWarmFormats();
      return;
    }
    YTDL.releaseAllPressed();
    YTDL.stopAllAnims();
    YTDL.closePanel();
    YTDL.resetVideoState(videoId);
    YTDL.syncProgressClipBar();
    updateButtonBusy();

    document.querySelectorAll(".ytdl-panel").forEach((stalePanel) => {
      if (stalePanel._resizeObserver) {
        stalePanel._resizeObserver.disconnect();
      }
      stalePanel.remove();
    });
    state.panel = null;

    setTimeout(ensureButton, 250);
    setTimeout(ensureButton, 1200);
    YTDL.scheduleWarmFormats();
  }

  function scheduleShortsSync() {
    if (shortsSyncQueued) return;
    shortsSyncQueued = true;
    queueMicrotask(() => {
      shortsSyncQueued = false;
      if (!YTDL.isShortsPage()) return;
      onNavigate();
      setTimeout(() => {
        if (YTDL.isShortsPage()) onNavigate();
      }, 80);
    });
  }

  function onFullscreenChange() {
    ensureButton();
    if (state.open) {
      YTDL.updatePanelPosition();
      requestAnimationFrame(YTDL.updateBodyScrollFade);
    }
  }

  function onWindowResize() {
    if (state.open) {
      YTDL.updatePanelPosition();
      requestAnimationFrame(YTDL.updateBodyScrollFade);
    }
  }

  function onDocumentKeyDown(event) {
    if (event.key === "Escape" && state.open) YTDL.closePanel();
  }

  function onDocumentClick(event) {
    if (!state.open) return;
    if (Date.now() - YTDL.getLastClipDragAt() < 200) return;
    const panel = state.panel || document.querySelector(".ytdl-panel");
    if (!panel) return;
    if (
      panel.contains(event.target) ||
      (event.target.closest &&
        (event.target.closest(".ytdl-button") ||
          event.target.closest(".ytdl-shorts-btn") ||
          event.target.closest(".ytdl-yt-clip-overlay")))
    ) {
      return;
    }
    YTDL.closePanel();
  }

  function teardownYoutube() {
    if (shortsObserver) {
      shortsObserver.disconnect();
      shortsObserver = null;
    }
    if (ensureIntervalId !== null) {
      clearInterval(ensureIntervalId);
      ensureIntervalId = null;
    }
    if (listenersAttached) {
      document.removeEventListener("yt-navigate-finish", onNavigate);
      document.removeEventListener("yt-page-data-updated", onNavigate);
      window.removeEventListener("popstate", onNavigate);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("resize", onWindowResize);
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      document.removeEventListener("click", onDocumentClick, true);
      listenersAttached = false;
    }
  }

  function initYoutube() {
    teardownYoutube();

    if (typeof MutationObserver === "function" && document.body) {
      shortsObserver = new MutationObserver((mutations) => {
        if (!YTDL.isShortsPage()) return;
        for (const m of mutations) {
          if (m.type === "attributes" && m.target && m.target.tagName === "YTD-REEL-VIDEO-RENDERER") {
            scheduleShortsSync();
            return;
          }
          if (m.type === "childList") {
            for (const node of m.addedNodes) {
              if (
                node &&
                node.nodeType === 1 &&
                (node.tagName === "YTD-REEL-VIDEO-RENDERER" ||
                  node.tagName === "REEL-ACTION-BAR-VIEW-MODEL" ||
                  (node.querySelector &&
                    node.querySelector(
                      "ytd-reel-video-renderer[is-active], reel-action-bar-view-model, #actions"
                    )))
              ) {
                scheduleShortsSync();
                return;
              }
            }
          }
        }
      });
      shortsObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["is-active"]
      });
    }

    document.addEventListener("yt-navigate-finish", onNavigate);
    document.addEventListener("yt-page-data-updated", onNavigate);
    window.addEventListener("popstate", onNavigate);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("resize", onWindowResize);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    document.addEventListener("click", onDocumentClick, true);
    listenersAttached = true;

    ensureIntervalId = setInterval(ensureButton, 1000);
    ensureButton();
    YTDL.scheduleWarmFormats();
  }

  YTDL.updateButtonBusy = updateButtonBusy;
  YTDL.ensureShortsButton = ensureShortsButton;
  YTDL.ensureButton = ensureButton;
  YTDL.onNavigate = onNavigate;
  YTDL.teardownYoutube = teardownYoutube;
  YTDL.initYoutube = initYoutube;
})();
