export const PIER_CAMERA_BASE_URL = "https://localhost/";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Hermes does not include Node's Buffer, so encode fMP4 chunks with standard Base64 in JS. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const chunk = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      BASE64_ALPHABET[(chunk >>> 18) & 63]! +
      BASE64_ALPHABET[(chunk >>> 12) & 63]! +
      BASE64_ALPHABET[(chunk >>> 6) & 63]! +
      BASE64_ALPHABET[chunk & 63]!;
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const value = bytes[index]!;
    out += BASE64_ALPHABET[(value >>> 2) & 63]! + BASE64_ALPHABET[(value << 4) & 63]! + "==";
  } else if (remaining === 2) {
    const value = (bytes[index]! << 8) | bytes[index + 1]!;
    out +=
      BASE64_ALPHABET[(value >>> 10) & 63]! +
      BASE64_ALPHABET[(value >>> 4) & 63]! +
      BASE64_ALPHABET[(value << 2) & 63]! +
      "=";
  }
  return out;
}

export type PierCameraWebViewMessage =
  | { readonly type: "ready" }
  | { readonly type: "state"; readonly state: "streaming" | "unsupported" | "error" };

export function parsePierCameraMessage(raw: string): PierCameraWebViewMessage | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof parsed !== "object" || parsed === null) return null;
    if (parsed["type"] === "ready") return { type: "ready" };
    if (
      parsed["type"] === "state" &&
      (parsed["state"] === "streaming" ||
        parsed["state"] === "unsupported" ||
        parsed["state"] === "error")
    ) {
      return { type: "state", state: parsed["state"] };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildPierCameraHtml(backgroundHex = "#09090b"): string {
  const safeBackground = /^#[0-9a-fA-F]{3,8}$/.test(backgroundHex) ? backgroundHex : "#09090b";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${safeBackground};
    display: flex;
    align-items: center;
    justify-content: center;
  }
  video {
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: ${safeBackground};
  }
</style>
</head>
<body>
<video id="v" autoplay muted playsinline></video>
<script>
(function () {
  var post = function (payload) {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify(payload));
    }
  };
  var MSE = window.ManagedMediaSource || window.MediaSource;
  if (!MSE) {
    post({ type: "state", state: "unsupported" });
    return;
  }
  var MAX_LATENCY_SEC = 1;
  var KEEP_BEHIND_SEC = 10;
  var MAX_QUEUED_SEGMENTS = 90;
  var MIN_SEEK_INTERVAL_MS = 1000;
  var video = document.getElementById("v");
  var queue = [];
  var mediaSource = null;
  var sourceBuffer = null;
  var waitForKeyframe = false;
  var lastSeekAt = 0;

  var decodeBase64 = function (b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  var resetMediaSource = function () {
    if (mediaSource && mediaSource._url) {
      try { URL.revokeObjectURL(mediaSource._url); } catch (e) {}
    }
    mediaSource = new MSE();
    var url = URL.createObjectURL(mediaSource);
    mediaSource._url = url;
    sourceBuffer = null;
    waitForKeyframe = false;
    video.disableRemotePlayback = true;
    video.src = url;
    mediaSource.addEventListener("sourceopen", pump);
  };

  var pump = function () {
    if (!mediaSource || mediaSource.readyState !== "open") return;
    if (!sourceBuffer) {
      var init = null;
      for (var i = 0; i < queue.length; i++) {
        if (queue[i].type === "init") { init = queue[i]; break; }
      }
      if (!init) return;
      var mime = 'video/mp4; codecs="' + init.codec + '"';
      if (!MSE.isTypeSupported(mime)) {
        post({ type: "state", state: "unsupported" });
        return;
      }
      sourceBuffer = mediaSource.addSourceBuffer(mime);
      // Keep sparse exposures contiguous even when their RTP timestamps are far apart.
      sourceBuffer.mode = "sequence";
      sourceBuffer.addEventListener("updateend", pump);
      sourceBuffer.addEventListener("error", function () {
        post({ type: "state", state: "error" });
      });
    }
    if (sourceBuffer.updating) return;
    var buffered = sourceBuffer.buffered;
    if (buffered.length > 0) {
      var end = buffered.end(buffered.length - 1);
      var now = Date.now();
      if (
        video.readyState >= 2 &&
        !video.seeking &&
        end - video.currentTime > MAX_LATENCY_SEC &&
        now - lastSeekAt >= MIN_SEEK_INTERVAL_MS
      ) {
        lastSeekAt = now;
        video.currentTime = Math.max(buffered.start(buffered.length - 1), end - 0.1);
      }
      if (video.currentTime - buffered.start(0) > KEEP_BEHIND_SEC * 2) {
        sourceBuffer.remove(buffered.start(0), video.currentTime - KEEP_BEHIND_SEC);
        return;
      }
    }
    var next = queue.shift();
    if (next) {
      try {
        sourceBuffer.appendBuffer(next.data);
      } catch (e) {
        post({ type: "state", state: "error" });
      }
    }
  };

  video.addEventListener("loadeddata", function () {
    post({ type: "state", state: "streaming" });
  });
  video.addEventListener("canplay", function () {
    var p = video.play();
    if (p && p.catch) p.catch(function () {});
  });
  video.addEventListener("error", function () {
    post({ type: "state", state: "error" });
  });

  window.__mcPushSegment = function (kind, codec, keyframe, b64) {
    var bytes = decodeBase64(b64);
    if (kind === "init") {
      if (sourceBuffer) {
        queue = [];
        resetMediaSource();
      }
      queue.push({ type: "init", codec: codec, data: bytes });
      waitForKeyframe = false;
    } else {
      if (waitForKeyframe && !keyframe) return;
      waitForKeyframe = false;
      if (queue.length >= MAX_QUEUED_SEGMENTS) {
        queue = queue.filter(function (item) { return item.type === "init"; });
        waitForKeyframe = !keyframe;
        if (waitForKeyframe) return;
      }
      queue.push({ type: "media", keyframe: Boolean(keyframe), data: bytes });
    }
    pump();
  };

  resetMediaSource();
  post({ type: "ready" });
})();
</script>
</body>
</html>`;
}
