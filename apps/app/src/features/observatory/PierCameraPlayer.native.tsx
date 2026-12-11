import { openObservatoryCameraSocket } from "@discovery/protocol/camera";
import { createFmp4Muxer, type Fmp4Output } from "@discovery/protocol/fmp4";
import * as React from "react";
import { ActivityIndicator, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import {
  PIER_CAMERA_BASE_URL,
  buildPierCameraHtml,
  parsePierCameraMessage,
  uint8ArrayToBase64,
} from "./pierCameraHtml";
import type { CameraStreamState, PierCameraPlayerProps } from "./PierCameraPlayer.web";

interface EncodedSegment {
  readonly type: "init" | "media";
  readonly codec: string;
  readonly keyframe: boolean;
  readonly b64: string;
}

export function PierCameraPlayer({ resolveStreamUrl, rigId, detail, fill }: PierCameraPlayerProps) {
  const webViewRef = React.useRef<WebView<object> | null>(null);
  const webViewReadyRef = React.useRef(false);
  const lastInitRef = React.useRef<EncodedSegment | null>(null);

  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<CameraStreamState>("connecting");
  const html = React.useMemo(() => buildPierCameraHtml("#09090b"), []);

  React.useEffect(() => {
    setState("connecting");
    const abort = new AbortController();
    const muxer = createFmp4Muxer();
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let currentCodec = "avc1.42C01F";
    lastInitRef.current = null;
    webViewReadyRef.current = false;

    const injectSegment = (segment: EncodedSegment) => {
      const view = webViewRef.current;
      if (!view || !webViewReadyRef.current) return;
      const script = `window.__mcPushSegment&&window.__mcPushSegment(${JSON.stringify(segment.type)},${JSON.stringify(segment.codec)},${segment.keyframe ? "true" : "false"},${JSON.stringify(segment.b64)});true;`;
      view.injectJavaScript(script);
    };

    const pushOutputs = (outputs: ReadonlyArray<Fmp4Output>) => {
      for (const output of outputs) {
        if (output.type === "init") currentCodec = output.codec;
        const encoded: EncodedSegment = {
          type: output.type,
          codec: output.type === "init" ? output.codec : currentCodec,
          keyframe: output.type === "media" ? output.keyframe : false,
          b64: uint8ArrayToBase64(output.data),
        };
        if (encoded.type === "init") lastInitRef.current = encoded;
        injectSegment(encoded);
      }
    };

    void (async () => {
      try {
        const streamUrl = await resolveStreamUrl(abort.signal);
        if (abort.signal.aborted) return;
        openObservatoryCameraSocket({
          url: streamUrl,
          signal: abort.signal,
          onEvent: (event) => {
            if (abort.signal.aborted) return;
            if (event.type === "error") {
              setState(event.code === "connection" ? "error" : "unsupported");
            } else if (event.type === "closed") {
              if (event.code !== 1000) setState("error");
            } else if (event.type === "frame") {
              clearTimeout(frameTimer);
              pushOutputs(muxer.push(event.value));
              frameTimer = setTimeout(() => pushOutputs(muxer.flush()), 150);
            }
          },
        });
      } catch {
        if (!abort.signal.aborted) setState("error");
      }
    })();

    return () => {
      clearTimeout(frameTimer);
      abort.abort();
    };
  }, [resolveStreamUrl, rigId, attempt]);

  const handleWebViewMessage = (event: WebViewMessageEvent) => {
    const message = parsePierCameraMessage(event.nativeEvent.data);
    if (!message) return;
    if (message.type === "ready") {
      webViewReadyRef.current = true;
      const cachedInit = lastInitRef.current;
      if (cachedInit !== null && webViewRef.current) {
        const script = `window.__mcPushSegment&&window.__mcPushSegment(${JSON.stringify(cachedInit.type)},${JSON.stringify(cachedInit.codec)},false,${JSON.stringify(cachedInit.b64)});true;`;
        webViewRef.current.injectJavaScript(script);
      }
      return;
    }
    setState(message.state);
  };

  return (
    <View
      className={fill ? "flex-1 overflow-hidden bg-black" : "overflow-hidden rounded-lg border border-border bg-black"}
      style={fill ? undefined : { height: 240 }}
    >
      <WebView<object>
        key={`${rigId ?? "default"}:${attempt}`}
        ref={webViewRef}
        source={{ html, baseUrl: PIER_CAMERA_BASE_URL }}
        originWhitelist={["*"]}
        scrollEnabled={false}
        bounces={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        mixedContentMode="always"
        contentInsetAdjustmentBehavior="never"
        setSupportMultipleWindows={false}
        style={{ flex: 1, backgroundColor: "#09090b" }}
        onMessage={handleWebViewMessage}
        onError={() => setState("error")}
        onHttpError={() => setState("error")}
        onShouldStartLoadWithRequest={(req) =>
          req.url === "about:blank" || req.url === PIER_CAMERA_BASE_URL
        }
      />
      {state !== "streaming" ? (
        <View
          className="absolute inset-0 items-center justify-center gap-3 px-4"
          style={{ backgroundColor: "rgba(9, 9, 11, 0.78)" }}
        >
          {state === "connecting" ? (
            <>
              <ActivityIndicator color="#fafafa" />
              <Text className="text-center text-xs text-white">Connecting to pier camera...</Text>
            </>
          ) : state === "unsupported" ? (
            <Text className="text-center text-xs text-white">
              H.264 MSE playback is unavailable on this WebView.
            </Text>
          ) : (
            <>
              <Text className="text-center text-xs text-white">
                {detail ?? "Pier camera stream interrupted."}
              </Text>
              <Button
                variant="secondary"
                size="sm"
                onPress={() => {
                  webViewReadyRef.current = false;
                  setAttempt((n) => n + 1);
                }}
              >
                <Text>Retry</Text>
              </Button>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
