import * as React from "react";
import { Image, Platform } from "react-native";

import { isDesktopShell } from "../lib/desktopShell";

const imageSize = { width: "100%", height: "100%" } as const;
const jpegPrefix = "data:image/jpeg;base64,";

export function FramePreview({
  uri,
  alt,
  fit = "contain",
  onError,
}: {
  readonly uri: string;
  readonly alt: string;
  readonly fit?: "contain" | "cover";
  readonly onError?: () => void;
}) {
  const useBlob = Platform.OS === "web" && isDesktopShell() && uri.startsWith(jpegPrefix);
  const [preview, setPreview] = React.useState<{ source: string; url: string }>();

  React.useEffect(() => {
    if (!useBlob) return;
    let url: string;
    try {
      const bytes = Uint8Array.from(atob(uri.slice(jpegPrefix.length)), (byte) => byte.charCodeAt(0));
      url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
    } catch {
      setPreview({ source: uri, url: uri });
      return;
    }
    setPreview({ source: uri, url });
    return () => URL.revokeObjectURL(url);
  }, [uri, useBlob]);

  if (Platform.OS !== "web") {
    return <Image source={{ uri }} accessibilityLabel={alt} resizeMode={fit} onError={onError} style={imageSize} />;
  }
  const src = useBlob ? (preview?.source === uri ? preview.url : undefined) : uri;
  if (src === undefined) return null;
  return (
    <img
      src={src}
      alt={alt}
      onError={() => {
        if (src !== uri) setPreview({ source: uri, url: uri });
        else onError?.();
      }}
      decoding="async"
      style={{ ...imageSize, objectFit: fit, display: "block" }}
    />
  );
}
