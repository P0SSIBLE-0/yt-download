(() => {
  "use strict";
  if (window.__ytdlPageBridgeLoaded) return;
  window.__ytdlPageBridgeLoaded = true;

  function pickPlayerResponse(videoId) {
    const candidates = [];
    try {
      const moviePlayer = document.querySelector("#movie_player");
      if (moviePlayer && typeof moviePlayer.getPlayerResponse === "function") {
        candidates.push(moviePlayer.getPlayerResponse());
      }
    } catch {}
    try {
      const shortsPlayer = document.querySelector("#shorts-player");
      if (shortsPlayer && typeof shortsPlayer.getPlayerResponse === "function") {
        candidates.push(shortsPlayer.getPlayerResponse());
      }
    } catch {}
    try {
      if (window.ytInitialPlayerResponse) {
        candidates.push(window.ytInitialPlayerResponse);
      }
    } catch {}

    for (const pr of candidates) {
      if (!pr || typeof pr !== "object") continue;
      const details = pr.videoDetails;
      if (details && details.videoId === videoId && pr.streamingData) {
        return pr;
      }
    }
    return null;
  }

  function trimPlayerResponse(pr) {
    const details = pr.videoDetails || {};
    const streaming = pr.streamingData || {};
    const captionsRenderer =
      pr.captions && pr.captions.playerCaptionsTracklistRenderer
        ? pr.captions.playerCaptionsTracklistRenderer
        : null;

    const mapFormat = (f) => ({
      itag: f.itag,
      mimeType: f.mimeType || "",
      width: f.width || null,
      height: f.height || null,
      fps: f.fps || null,
      contentLength: f.contentLength || null,
      bitrate: f.bitrate || null,
      averageBitrate: f.averageBitrate || null,
      qualityLabel: f.qualityLabel || "",
      audioQuality: f.audioQuality || "",
      isDrc: Boolean(f.isDrc)
    });

    const thumbs =
      details.thumbnail && Array.isArray(details.thumbnail.thumbnails)
        ? details.thumbnail.thumbnails
        : [];
    const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url : null;

    const captionTracks =
      captionsRenderer && Array.isArray(captionsRenderer.captionTracks)
        ? captionsRenderer.captionTracks.map((t) => ({
            languageCode: t.languageCode || "",
            kind: t.kind || "",
            baseUrl: typeof t.baseUrl === "string" ? t.baseUrl : "",
            name:
              (t.name && (t.name.simpleText || (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) ||
              t.languageCode ||
              ""
          }))
        : [];

    return {
      id: String(details.videoId || ""),
      title: String(details.title || "YouTube video"),
      uploader: String(details.author || ""),
      duration: Number(details.lengthSeconds) || null,
      thumbnail: typeof bestThumb === "string" ? bestThumb : null,
      isLive: Boolean(details.isLive || details.isLiveContent || details.isUpcoming),
      formats: Array.isArray(streaming.formats) ? streaming.formats.map(mapFormat) : [],
      adaptiveFormats: Array.isArray(streaming.adaptiveFormats)
        ? streaming.adaptiveFormats.map(mapFormat)
        : [],
      captionTracks
    };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.type !== "YTDL_PAGE_PLAYER_REQ") {
      return;
    }
    const { reqId, videoId } = event.data;
    const pr = videoId ? pickPlayerResponse(videoId) : null;
    window.postMessage(
      {
        type: "YTDL_PAGE_PLAYER_RES",
        reqId,
        data: pr ? trimPlayerResponse(pr) : null
      },
      "*"
    );
  });
})();
