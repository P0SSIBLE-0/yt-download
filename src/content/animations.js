(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});

  const motionApi = (typeof window !== "undefined" && window.__ytdlMotion) || {};
  const motionAnimate = typeof motionApi.animate === "function" ? motionApi.animate : null;
  const motionSpring = typeof motionApi.spring === "function" ? motionApi.spring : undefined;
  const reducedMotionQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;

  const activeAnims = new Map();
  const elAnims = new WeakMap();
  const pressedElements = new Set();

  function prefersReducedMotion() {
    return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  }

  function hasMotion() {
    return Boolean(motionAnimate && !prefersReducedMotion());
  }

  function cancelHandle(anim) {
    if (!anim) return;
    try {
      if (typeof anim.stop === "function") anim.stop();
      else if (typeof anim.cancel === "function") anim.cancel();
    } catch {}
  }

  function stopAnim(key) {
    const prev = activeAnims.get(key);
    if (!prev) return;
    activeAnims.delete(key);
    cancelHandle(prev);
  }

  function stopAllAnims() {
    for (const key of Array.from(activeAnims.keys())) {
      stopAnim(key);
    }
  }

  function applyInstantStyles(el, keyframes) {
    for (const [prop, val] of Object.entries(keyframes)) {
      const finalVal = Array.isArray(val) ? val[val.length - 1] : val;
      if (finalVal !== undefined && finalVal !== null) {
        el.style[prop] = String(finalVal);
      }
    }
  }

  function runMotion(key, el, keyframes, options) {
    stopAnim(key);
    if (!el) return null;
    if (!motionAnimate || prefersReducedMotion()) {
      applyInstantStyles(el, keyframes);
      return null;
    }
    const anim = motionAnimate(el, keyframes, options);
    activeAnims.set(key, anim);
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (activeAnims.get(key) === anim) activeAnims.delete(key);
        })
        .catch(() => {});
    }
    return anim;
  }

  function runElMotion(el, keyframes, options) {
    if (!el) return null;
    const prev = elAnims.get(el);
    if (prev) {
      elAnims.delete(el);
      cancelHandle(prev);
    }
    if (!motionAnimate || prefersReducedMotion()) {
      applyInstantStyles(el, keyframes);
      return null;
    }
    const anim = motionAnimate(el, keyframes, options);
    elAnims.set(el, anim);
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (elAnims.get(el) === anim) elAnims.delete(el);
        })
        .catch(() => {});
    }
    return anim;
  }

  function pressDown(el) {
    if (!el || el.disabled) return;
    pressedElements.add(el);
    runElMotion(el, { transform: "scale(0.95)" }, { duration: 0.08, ease: "easeOut" });
  }

  function releasePressedElement(el) {
    if (!el || !pressedElements.has(el)) return;
    pressedElements.delete(el);
    runElMotion(
      el,
      { transform: "scale(1)" },
      motionSpring ? { type: motionSpring, duration: 0.2, bounce: 0.2 } : { duration: 0.14 }
    );
  }

  function releaseAllPressed() {
    if (!pressedElements.size) return;
    for (const el of Array.from(pressedElements)) {
      releasePressedElement(el);
    }
  }

  function getPressTarget(node) {
    if (!node || !node.closest) return null;
    const direct = node.closest(
      ".ytdl-tab, .ytdl-codec-opt, .ytdl-row-dl-btn, .ytdl-btn, .ytdl-cancel, .ytdl-open-folder, .ytdl-close, .ytdl-shorts-btn"
    );
    if (direct && !direct.disabled) return direct;
    const row = node.closest(".ytdl-row:not(.ytdl-row-asset)");
    if (row && !row.disabled) return row.querySelector(".ytdl-row-dl");
    return null;
  }

  function syncPillIndicator(container, activeBtn, animKey, shouldAnimate) {
    if (!container || !activeBtn) return;
    const indicator = container.querySelector(".ytdl-pill-indicator");
    if (!indicator) return;
    const x = activeBtn.offsetLeft;
    const w = activeBtn.offsetWidth;
    if (w <= 0) return;

    const alreadyPositioned = indicator.dataset.positioned === "1";
    indicator.dataset.positioned = "1";

    if (!shouldAnimate || !alreadyPositioned) {
      stopAnim(animKey);
      indicator.style.transform = `translateX(${x}px)`;
      indicator.style.width = `${w}px`;
      return;
    }

    runMotion(
      animKey,
      indicator,
      {
        transform: `translateX(${x}px)`,
        width: `${w}px`
      },
      motionSpring ? { type: motionSpring, duration: 0.26, bounce: 0.1 } : { duration: 0.2 }
    );
  }

  function animatePanelOpen(panel) {
    return runMotion(
      "panel",
      panel,
      {
        opacity: [0, 1],
        transform: ["translateY(8px) scale(0.97)", "translateY(0px) scale(1)"]
      },
      motionSpring ? { type: motionSpring, duration: 0.24, bounce: 0.12 } : { duration: 0.2 }
    );
  }

  function animatePanelClose(panel, isStillClosed) {
    if (!hasMotion()) {
      stopAnim("panel");
      panel.hidden = true;
      panel.style.opacity = "";
      panel.style.transform = "";
      return;
    }
    const anim = runMotion(
      "panel",
      panel,
      {
        opacity: [1, 0],
        transform: ["translateY(0px) scale(1)", "translateY(6px) scale(0.98)"]
      },
      { duration: 0.14, ease: "easeOut" }
    );
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (isStillClosed() && (!activeAnims.has("panel") || activeAnims.get("panel") === anim)) {
            panel.hidden = true;
          }
        })
        .catch(() => {});
    } else {
      panel.hidden = true;
    }
  }

  function animatePanelHeight(panel, fromHeight, toHeight, onDone) {
    panel.style.height = `${fromHeight}px`;
    const anim = runMotion(
      "panel-height",
      panel,
      { height: [`${fromHeight}px`, `${toHeight}px`] },
      { duration: 0.22, ease: [0.2, 0, 0, 1] }
    );
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (!activeAnims.has("panel-height") || activeAnims.get("panel-height") === anim) {
            panel.style.height = "";
            if (onDone) onDone();
          }
        })
        .catch(() => {});
    } else {
      panel.style.height = "";
    }
  }

  function animateDrawerOpen(key, el, isStillOpen, onDone, duration = 0.22) {
    stopAnim(key);
    el.hidden = false;
    el.style.height = "0px";
    const targetHeight = el.scrollHeight;
    const anim = runMotion(
      key,
      el,
      { height: ["0px", `${targetHeight}px`], opacity: [0, 1] },
      { duration, ease: [0.2, 0, 0, 1] }
    );
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (isStillOpen() && (!activeAnims.has(key) || activeAnims.get(key) === anim)) {
            el.style.height = "auto";
            if (onDone) onDone();
          }
        })
        .catch(() => {});
    } else {
      el.style.height = "auto";
    }
  }

  function animateDrawerClose(key, el, isStillClosed, onDone) {
    const currentHeight = el.offsetHeight;
    stopAnim(key);
    if (currentHeight <= 0 || !hasMotion()) {
      el.hidden = true;
      el.style.height = !hasMotion() ? "" : "0px";
      el.style.opacity = !hasMotion() ? "" : "0";
      return;
    }
    el.style.height = `${currentHeight}px`;
    const anim = runMotion(
      key,
      el,
      { height: [`${currentHeight}px`, "0px"], opacity: [1, 0] },
      { duration: 0.18, ease: [0.2, 0, 0, 1] }
    );
    if (anim && anim.finished) {
      anim.finished
        .then(() => {
          if (isStillClosed() && (!activeAnims.has(key) || activeAnims.get(key) === anim)) {
            el.hidden = true;
            el.style.height = "0px";
            if (onDone) onDone();
          }
        })
        .catch(() => {});
    } else {
      el.hidden = true;
      el.style.height = "0px";
    }
  }

  function animateProgressFill(fill, percent, indeterminate) {
    if (indeterminate) {
      stopAnim("progress-fill");
      fill.style.transform = "";
      fill.classList.add("ytdl-indeterminate");
      return;
    }
    fill.classList.remove("ytdl-indeterminate");
    const scale = Math.max(0, Math.min(1, percent / 100));
    runMotion(
      "progress-fill",
      fill,
      { transform: `scaleX(${scale})` },
      { duration: 0.16, ease: "easeOut" }
    );
  }

  YTDL.motionSpring = motionSpring;
  YTDL.prefersReducedMotion = prefersReducedMotion;
  YTDL.hasMotion = hasMotion;
  YTDL.stopAnim = stopAnim;
  YTDL.stopAllAnims = stopAllAnims;
  YTDL.runMotion = runMotion;
  YTDL.runElMotion = runElMotion;
  YTDL.pressDown = pressDown;
  YTDL.releasePressedElement = releasePressedElement;
  YTDL.releaseAllPressed = releaseAllPressed;
  YTDL.getPressTarget = getPressTarget;
  YTDL.syncPillIndicator = syncPillIndicator;
  YTDL.animatePanelOpen = animatePanelOpen;
  YTDL.animatePanelClose = animatePanelClose;
  YTDL.animatePanelHeight = animatePanelHeight;
  YTDL.animateDrawerOpen = animateDrawerOpen;
  YTDL.animateDrawerClose = animateDrawerClose;
  YTDL.animateProgressFill = animateProgressFill;
})();
