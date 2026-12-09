import type {
  ObservatoryCameraServerAction,
  ObservatoryCameraServerStatus,
  ObservatoryStatus,
} from "@mission-control/protocol/observatory";
import { Play, Server, Square, Video } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";
import { PierCameraPlayer } from "./PierCameraPlayer";

export function PierCameraCard({
  pierCamera,
}: {
  readonly pierCamera: ObservatoryStatus["pierCamera"];
}) {
  const { client, activeRigId, refreshStatus } = useNode();
  const [watching, setWatching] = React.useState(() => pierCamera.state === "online");
  const [serverOpen, setServerOpen] = React.useState(false);
  const [serverStatus, setServerStatus] = React.useState<ObservatoryCameraServerStatus | null>(
    null,
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const resolveStreamUrl = React.useCallback(
    async (signal: AbortSignal) => {
      if (!client) throw new Error("Client unavailable");
      return client.createCameraStreamUrl(activeRigId, signal);
    },
    [client, activeRigId],
  );

  if (pierCamera.state === "notConfigured" || !client) return null;

  const runServerAction = async (action: ObservatoryCameraServerAction) => {
    setBusy(true);
    setError(null);
    try {
      const next = await client.cameraServer(action);
      setServerStatus(next);
      await refreshStatus();
      if (action === "start" && next.running) {
        setWatching(true);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 pb-3">
        <View className="flex-row items-center gap-2">
          <Video size={16} color="#a1a1aa" />
          <CardTitle>Pier Camera</CardTitle>
          <Badge variant={pierCamera.state === "online" ? "success" : "secondary"}>
            <Text>{pierCamera.state === "online" ? "Online" : "Offline"}</Text>
          </Badge>
        </View>
        <View className="flex-row items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              const nextOpen = !serverOpen;
              setServerOpen(nextOpen);
              if (nextOpen && serverStatus === null) {
                void runServerAction("status");
              }
            }}
          >
            <Server size={13} color="#fafafa" />
            <Text>Server</Text>
          </Button>
          <Button
            variant={watching ? "secondary" : "default"}
            size="sm"
            onPress={() => setWatching((prev) => !prev)}
          >
            {watching ? <Square size={13} color="#fafafa" /> : <Play size={13} color="#18181b" />}
            <Text>{watching ? "Stop" : "Watch"}</Text>
          </Button>
        </View>
      </CardHeader>
      <CardContent className="gap-3">
        {serverOpen ? (
          <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 p-3">
            <Text className="flex-1 text-xs text-muted-foreground">
              {serverStatus === null
                ? "Checking camera server..."
                : serverStatus.running
                  ? "Local RTSP camera server running"
                  : (serverStatus.detail ?? "Camera server stopped")}
            </Text>
            <View className="flex-row gap-2">
              {serverStatus?.running ? (
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  onPress={() => void runServerAction("stop")}
                >
                  <Text>Stop server</Text>
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={busy}
                  onPress={() => void runServerAction("start")}
                >
                  <Text>Start server</Text>
                </Button>
              )}
            </View>
          </View>
        ) : null}

        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {watching ? (
          <PierCameraPlayer
            resolveStreamUrl={resolveStreamUrl}
            rigId={activeRigId}
            detail={pierCamera.detail}
          />
        ) : (
          <View className="rounded-lg border border-border bg-muted/40 px-3 py-2.5">
            <Text className="text-xs text-muted-foreground">
              {pierCamera.state === "online"
                ? "Camera feed ready. Select Watch to open the live H.264 stream."
                : (pierCamera.detail ?? "Pier camera is offline.")}
            </Text>
          </View>
        )}
      </CardContent>
    </Card>
  );
}
