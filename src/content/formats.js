(() => {
  "use strict";
  const YTDL = (window.__YTDL__ ||= {});
  const state = YTDL.state;

  function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return "size unknown";
    const units = ["B", "KB", "MB", "GB"];
    let value = Number(bytes);
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    const rounded = index === 0 || value >= 10 ? Math.round(value) : value.toFixed(1);
    return `${rounded} ${units[index]}`;
  }

  function audioLabel(format) {
    const kbps = Math.round(format.abr || format.tbr || 0);
    return kbps ? `${kbps}k` : format.formatNote || "Audio";
  }

  function effectiveHeight(format) {
    const w = Number(format && format.width) || 0;
    const h = Number(format && format.height) || 0;
    return w && h ? Math.min(w, h) : h;
  }

  function resolutionTier(format) {
    if (!format || format.kind === "audio") return { tierHeight: 0, label: "Audio" };
    const w = Number(format.width) || 0;
    const h = Number(format.height) || 0;
    const shortEdge = w && h ? Math.min(w, h) : h;
    const longEdge = w && h ? Math.max(w, h) : w;
    if (shortEdge >= 4320 || longEdge >= 7680) return { tierHeight: 4320, label: "8K" };
    if (shortEdge >= 2160 || longEdge >= 3840) return { tierHeight: 2160, label: "4K" };
    if (shortEdge >= 1440 || longEdge >= 2560) return { tierHeight: 1440, label: "1440p" };
    if (shortEdge >= 1080 || longEdge >= 1920) return { tierHeight: 1080, label: "1080p" };
    if (shortEdge >= 720 || longEdge >= 1280) return { tierHeight: 720, label: "720p" };
    if (shortEdge >= 480 || longEdge >= 854) return { tierHeight: 480, label: "480p" };
    if (shortEdge >= 360 || longEdge >= 640) return { tierHeight: 360, label: "360p" };
    if (shortEdge >= 240 || longEdge >= 426) return { tierHeight: 240, label: "240p" };
    if (shortEdge >= 144 || longEdge >= 256) return { tierHeight: 144, label: "144p" };
    if (shortEdge > 0) return { tierHeight: shortEdge, label: `${shortEdge}p` };
    return { tierHeight: 0, label: format.formatNote || "Video" };
  }

  function isH264Format(format) {
    if (!format || format.kind === "audio") return false;
    return /^(?:avc1|avc|h264)\b/i.test(String(format.vcodec || "").trim());
  }

  function isModernVideoCodec(format) {
    if (!format || format.kind === "audio") return false;
    return /^(?:vp9|vp09|av01)\b/i.test(String(format.vcodec || "").trim());
  }

  function isDirectProtocol(format) {
    return !/m3u8|hls/i.test(String((format && format.protocol) || ""));
  }

  function needsPremiereTranscode(format) {
    if (!state.premiereReady || !format || format.kind === "audio") return false;
    return !isH264Format(format) || effectiveHeight(format) > 1080;
  }

  function isFormatBlocked(format, clipValidation) {
    if (!format) return true;
    const isAudio = format.kind === "audio";
    const missingFfmpegMerge =
      !isAudio && format.kind === "video" && state.formats && state.formats.ffmpeg === false;
    const missingFfmpegTranscode =
      !isAudio &&
      needsPremiereTranscode(format) &&
      state.formats &&
      state.formats.ffmpeg === false;
    const clipBlocked = Boolean(state.clip.enabled && clipValidation && !clipValidation.valid);
    return Boolean(missingFfmpegMerge || missingFfmpegTranscode || clipBlocked);
  }

  function codecLabel(format) {
    const codec = format.kind === "audio" ? format.acodec : format.vcodec;
    const text = String(codec || "");
    if (/opus/i.test(text)) return "OPUS";
    if (/mp4a|aac/i.test(text)) return "AAC";
    if (/av01/i.test(text)) return "AV1";
    if (/vp9|vp09/i.test(text)) return "VP9";
    if (/avc|h264/i.test(text)) return "H.264";
    return text.split(".")[0].toUpperCase() || (format.kind === "audio" ? "AUDIO" : "VIDEO");
  }

  function formatRowBytes(format, clipValidation) {
    const rawBytes = Number(format && format.filesize);
    if (!rawBytes || rawBytes <= 0) return { bytes: null, scaled: false };
    if (
      state.clip.enabled &&
      clipValidation &&
      clipValidation.valid &&
      clipValidation.videoDuration > 0 &&
      Number.isFinite(clipValidation.clipDuration)
    ) {
      const ratio = Math.max(0, Math.min(1, clipValidation.clipDuration / clipValidation.videoDuration));
      const minFloorBytes = 0.1 * 1024 * 1024;
      const scaledBytes = Math.max(minFloorBytes, rawBytes * ratio);
      return { bytes: scaledBytes, scaled: true };
    }
    return { bytes: rawBytes, scaled: false };
  }

  function formatRowSubtext(format, clipValidation) {
    const isAudio = format.kind === "audio";
    const { bytes, scaled } = formatRowBytes(format, clipValidation);
    const approx = format.kind === "video" || format.filesizeEstimated || scaled ? "~" : "";
    const sizeText = bytes ? `${approx}${fmtSize(bytes)}` : fmtSize(null);
    const parts = [];

    if (!isAudio && needsPremiereTranscode(format)) {
      parts.push(`${codecLabel(format)} → H.264`, sizeText);
    } else {
      parts.push(codecLabel(format), String(format.ext || "").toUpperCase(), sizeText);
    }

    if (state.showAllFormats && !isAudio && format.kind === "av") {
      parts.push("with audio");
    } else if (state.showAllFormats && !isDirectProtocol(format)) {
      parts.push("HLS");
    }

    return parts.filter(Boolean).join(" · ");
  }

  function videoScoreTuple(format, premiereReady, ffmpegMissing) {
    const usable = ffmpegMissing ? (format.kind === "av" ? 1 : 0) : 1;
    const codecRank = premiereReady
      ? isH264Format(format)
        ? 1
        : 0
      : isModernVideoCodec(format)
        ? 1
        : 0;
    const containerRank =
      premiereReady && isH264Format(format) ? (String(format.ext).toLowerCase() === "mp4" ? 1 : 0) : 0;
    const directRank = isDirectProtocol(format) ? 1 : 0;
    const tbr = Number(format.tbr) || 0;
    const size = Number(format.filesize) || 0;
    const avTie = format.kind === "av" ? 1 : 0;
    return [usable, codecRank, containerRank, directRank, tbr, size, avTie];
  }

  function isBetterVideoCandidate(candidate, currentBest, premiereReady, ffmpegMissing) {
    const a = videoScoreTuple(candidate, premiereReady, ffmpegMissing);
    const b = videoScoreTuple(currentBest, premiereReady, ffmpegMissing);
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  }

  function isBetterAudioCandidate(candidate, currentBest) {
    const aDirect = isDirectProtocol(candidate) ? 1 : 0;
    const bDirect = isDirectProtocol(currentBest) ? 1 : 0;
    if (aDirect !== bDirect) return aDirect > bDirect;
    const aRate = Number(candidate.abr || candidate.tbr) || 0;
    const bRate = Number(currentBest.abr || currentBest.tbr) || 0;
    if (aRate !== bRate) return aRate > bRate;
    return (Number(candidate.filesize) || 0) > (Number(currentBest.filesize) || 0);
  }

  function getTabFormats(rawOnly = false) {
    if (!state.formats) return [];
    const all = state.formats.formats || [];
    const list = all.filter((format) =>
      state.activeTab === "audio" ? format.kind === "audio" : format.kind !== "audio"
    );
    const ffmpegMissing = Boolean(state.formats && state.formats.ffmpeg === false);

    if (state.activeTab === "audio") {
      if (rawOnly) {
        return [...list].sort(
          (a, b) =>
            (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0) ||
            (isDirectProtocol(b) ? 1 : 0) - (isDirectProtocol(a) ? 1 : 0)
        );
      }
      const groups = new Map();
      for (const format of list) {
        const kbps = Math.round(format.abr || format.tbr || 0);
        const noteTag = String(format.formatNote || "")
          .replace(/,?\s*(?:low|medium|high|ultralow)\b/gi, "")
          .trim();
        const key = `${codecLabel(format)}:${kbps}:${noteTag}`;
        const existing = groups.get(key);
        if (!existing || isBetterAudioCandidate(format, existing)) {
          groups.set(key, format);
        }
      }
      return Array.from(groups.values()).sort(
        (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)
      );
    }

    if (rawOnly) {
      return [...list].sort(
        (a, b) =>
          resolutionTier(b).tierHeight - resolutionTier(a).tierHeight ||
          (b.fps || 0) - (a.fps || 0) ||
          (b.kind === "av" ? 1 : 0) - (a.kind === "av" ? 1 : 0) ||
          (b.tbr || 0) - (a.tbr || 0)
      );
    }

    const groups = new Map();
    for (const format of list) {
      const tier = resolutionTier(format);
      const fpsVal = Number(format.fps) || 0;
      const fpsBucket = fpsVal > 30 ? Math.round(fpsVal) : 0;
      const key = `${tier.tierHeight}:${fpsBucket}`;
      const existing = groups.get(key);
      if (!existing || isBetterVideoCandidate(format, existing, state.premiereReady, ffmpegMissing)) {
        groups.set(key, format);
      }
    }

    return Array.from(groups.values()).sort((a, b) => {
      const tierDiff = resolutionTier(b).tierHeight - resolutionTier(a).tierHeight;
      if (tierDiff !== 0) return tierDiff;
      const aFps = Number(a.fps) > 30 ? Math.round(a.fps) : 0;
      const bFps = Number(b.fps) > 30 ? Math.round(b.fps) : 0;
      return bFps - aFps;
    });
  }

  function buildSubtitleOptions(formatsData) {
    const options = [];
    const manual = Array.isArray(formatsData && formatsData.subtitles) ? formatsData.subtitles : [];
    const auto = Array.isArray(formatsData && formatsData.automatic_captions)
      ? formatsData.automatic_captions
      : [];

    for (const item of manual) {
      if (!item || !item.code) continue;
      options.push({
        key: `manual:${item.code}`,
        code: item.code,
        auto: false,
        baseUrl: item.baseUrl || "",
        label: item.name && item.name !== item.code ? item.name : item.code
      });
    }
    for (const item of auto) {
      if (!item || !item.code) continue;
      const base = item.name && item.name !== item.code ? item.name : item.code;
      options.push({
        key: `auto:${item.code}`,
        code: item.code,
        auto: true,
        baseUrl: item.baseUrl || "",
        label: /\(auto/i.test(base) ? base : `${base} (Auto)`
      });
    }
    return options;
  }

  function pickDefaultSubtitleOption(options) {
    if (!options.length) return null;
    return (
      options.find((o) => !o.auto && /^en$/i.test(o.code)) ||
      options.find((o) => !o.auto && /^en(?:-|$)/i.test(o.code)) ||
      options.find((o) => o.auto && /^en(?:-orig)?$/i.test(o.code)) ||
      options.find((o) => o.auto && /^en(?:-|$)/i.test(o.code)) ||
      options[0]
    );
  }

  function normalizePagePlayerData(raw) {
    if (!raw || !raw.id) return null;
    const duration = Number(raw.duration) || 0;
    const seen = new Set();
    const formats = [];

    const ingest = (item, isMuxed) => {
      if (!item || !item.itag || item.isDrc) return;
      const id = String(item.itag);
      if (seen.has(id)) return;
      seen.add(id);

      const mime = String(item.mimeType || "");
      const typeMatch = mime.match(/^([^/;]+)\/([^;]+)/i);
      const mediaType = typeMatch ? typeMatch[1].toLowerCase() : "";
      const rawExt = typeMatch ? typeMatch[2].toLowerCase() : "mp4";
      const codecsMatch = mime.match(/codecs="([^"]+)"/i);
      const codecs = codecsMatch ? codecsMatch[1].split(",").map((c) => c.trim()) : [];

      const isAudio = mediaType === "audio";
      const kind = isMuxed ? "av" : isAudio ? "audio" : "video";
      const ext = isAudio && rawExt === "mp4" ? "m4a" : rawExt;

      let vcodec = "none";
      let acodec = "none";
      if (kind === "av") {
        vcodec = codecs[0] || "avc1";
        acodec = codecs[1] || "mp4a.40.2";
      } else if (kind === "video") {
        vcodec = codecs[0] || "avc1";
      } else {
        acodec = codecs[0] || "mp4a.40.2";
      }

      const tbr = item.averageBitrate
        ? Math.round(item.averageBitrate / 1000)
        : item.bitrate
          ? Math.round(item.bitrate / 1000)
          : null;
      let filesize = item.contentLength ? Number(item.contentLength) : null;
      let filesizeEstimated = false;
      if (!filesize && duration && tbr) {
        filesize = Math.round(((tbr * 1000) / 8) * duration);
        filesizeEstimated = true;
      }

      formats.push({
        id,
        ext,
        kind,
        height: item.height || null,
        width: item.width || null,
        fps: item.fps || null,
        vcodec,
        acodec,
        dynamicRange: null,
        filesize,
        filesizeEstimated,
        tbr,
        abr: isAudio ? tbr : null,
        formatNote: item.qualityLabel || item.audioQuality || "",
        quality: "",
        protocol: "https"
      });
    };

    for (const f of raw.formats || []) ingest(f, true);
    for (const f of raw.adaptiveFormats || []) ingest(f, false);
    if (!formats.length) return null;

    const subtitles = [];
    const automatic_captions = [];
    for (const track of raw.captionTracks || []) {
      if (!track || !track.languageCode) continue;
      const entry = {
        code: String(track.languageCode).slice(0, 24),
        name: String(track.name || track.languageCode).slice(0, 80),
        baseUrl: typeof track.baseUrl === "string" ? track.baseUrl : ""
      };
      if (track.kind === "asr") automatic_captions.push(entry);
      else subtitles.push(entry);
    }

    return {
      id: raw.id,
      title: String(raw.title || "YouTube video").slice(0, 300),
      uploader: String(raw.uploader || "").slice(0, 160),
      duration: raw.duration || null,
      thumbnail: raw.thumbnail || null,
      isLive: Boolean(raw.isLive),
      subtitles,
      automatic_captions,
      formats,
      _isPreview: true
    };
  }

  YTDL.fmtSize = fmtSize;
  YTDL.normalizePagePlayerData = normalizePagePlayerData;
  YTDL.audioLabel = audioLabel;
  YTDL.effectiveHeight = effectiveHeight;
  YTDL.resolutionTier = resolutionTier;
  YTDL.isH264Format = isH264Format;
  YTDL.isModernVideoCodec = isModernVideoCodec;
  YTDL.isDirectProtocol = isDirectProtocol;
  YTDL.needsPremiereTranscode = needsPremiereTranscode;
  YTDL.isFormatBlocked = isFormatBlocked;
  YTDL.codecLabel = codecLabel;
  YTDL.formatRowBytes = formatRowBytes;
  YTDL.formatRowSubtext = formatRowSubtext;
  YTDL.getTabFormats = getTabFormats;
  YTDL.buildSubtitleOptions = buildSubtitleOptions;
  YTDL.pickDefaultSubtitleOption = pickDefaultSubtitleOption;
})();
