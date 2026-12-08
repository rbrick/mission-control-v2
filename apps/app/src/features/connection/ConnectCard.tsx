import { KeyRound, Plug, Server } from "lucide-react-native";
import * as React from "react";
import { View } from "react-native";

import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Text } from "../../components/ui/text";
import { parsePastedConnectString } from "../../lib/connectLink";
import { useNode } from "../../state/nodeContext";

/** Pairs a node. With `onDone` it adds another rig PC to the fleet instead of being the first. */
export function ConnectCard({ onDone }: { readonly onDone?: () => void } = {}) {
  const { suggestedOriginUrl, autoConnectError, connect } = useNode();
  const adding = onDone !== undefined;
  const [baseUrl, setBaseUrl] = React.useState(() =>
    adding ? "" : (suggestedOriginUrl ?? "http://127.0.0.1:3790"),
  );
  const [token, setToken] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (suggestedOriginUrl && !adding) {
      setBaseUrl(suggestedOriginUrl);
    }
  }, [suggestedOriginUrl, adding]);

  const handleBaseUrlChange = (text: string) => {
    const parsed = parsePastedConnectString(text);
    if (parsed) {
      setBaseUrl(parsed.baseUrl);
      setToken(parsed.token);
      setError(null);
      return;
    }
    setBaseUrl(text);
  };

  const handleTokenChange = (text: string) => {
    const parsed = parsePastedConnectString(text);
    if (parsed) {
      setBaseUrl(parsed.baseUrl);
      setToken(parsed.token);
      setError(null);
      return;
    }
    setToken(text);
  };

  const displayedError = error ?? (adding ? null : autoConnectError);

  const handleConnect = async () => {
    if (!baseUrl.trim() || !token.trim()) {
      setError("Enter both the Node URL and your Bearer token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await connect({ baseUrl, token });
      onDone?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className={adding ? "w-full max-w-md" : "mx-auto w-full max-w-md py-6"}>
      <Card>
        <CardHeader>
          <View className="flex-row items-center gap-2">
            <Server size={18} color="#fafafa" />
            <CardTitle>{adding ? "Pair another rig PC" : "Connect to Observatory Node"}</CardTitle>
          </View>
          <CardDescription>
            {adding
              ? "Each rig PC runs its own Mission Control Node. Paste its connect link to control it from here too."
              : "Connect to a running Mission Control Node (NINA, ASCOM Alpaca, or INDI) over LAN or Tailscale."}
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-4">
          <View className="gap-1.5">
            <Label nativeID="node-url">Node URL</Label>
            <Input
              aria-labelledby="node-url"
              value={baseUrl}
              onChangeText={handleBaseUrlChange}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="http://127.0.0.1:3790"
            />
          </View>
          <View className="gap-1.5">
            <Label nativeID="node-token">Bearer Token</Label>
            <View className="flex-row items-center gap-2">
              <KeyRound size={16} color="#a1a1aa" />
              <Input
                aria-labelledby="node-token"
                className="flex-1"
                value={token}
                onChangeText={handleTokenChange}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Paste token from mission-control-node"
              />
            </View>
          </View>

          {displayedError ? (
            <Alert variant="destructive">
              <AlertTitle>Connection failed</AlertTitle>
              <AlertDescription>{displayedError}</AlertDescription>
            </Alert>
          ) : null}

          <View className="flex-row gap-2">
            <Button className="flex-1" disabled={busy} onPress={() => void handleConnect()}>
              <Plug size={15} color="#18181b" />
              <Text>{busy ? "Connecting..." : adding ? "Pair node" : "Connect Node"}</Text>
            </Button>
            {adding ? (
              <Button variant="outline" disabled={busy} onPress={onDone}>
                <Text>Cancel</Text>
              </Button>
            ) : null}
          </View>

          <View className="rounded-lg border border-border bg-muted/50 p-3">
            <Text className="text-xs font-medium text-foreground">Quick start</Text>
            <Text className="mt-1 text-xs text-muted-foreground">
              Open the one-click <Text className="font-mono text-xs">#token=</Text> URL printed by{" "}
              <Text className="font-mono text-xs">mission-control-node serve</Text> or{" "}
              <Text className="font-mono text-xs">mission-control-node pair</Text> (or paste the
              full connect link into either box above).
            </Text>
          </View>
        </CardContent>
      </Card>
    </View>
  );
}
