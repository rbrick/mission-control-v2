import { FlaskConical, KeyRound, Plug, Server } from "lucide-react-native";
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

/** Pairs this app with a Discovery server. */
export function ConnectCard() {
  const { suggestedOriginUrl, autoConnectError, connect, startSimulator } = useNode();
  const [baseUrl, setBaseUrl] = React.useState(() => suggestedOriginUrl ?? "http://127.0.0.1:3780");
  const [token, setToken] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (suggestedOriginUrl) {
      setBaseUrl(suggestedOriginUrl);
    }
  }, [suggestedOriginUrl]);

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

  const displayedError = error ?? autoConnectError;

  const handleConnect = async () => {
    if (!baseUrl.trim() || !token.trim()) {
      setError("Enter both the server URL and its token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await connect({ baseUrl, token });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="mx-auto w-full max-w-md py-6">
      <Card>
        <CardHeader>
          <View className="flex-row items-center gap-2">
            <Server size={18} color="#fafafa" />
            <CardTitle>Connect to Discovery</CardTitle>
          </View>
          <CardDescription>
            Connect to your Discovery server, on this computer, your desktop or your homelab. It runs
            the agents and connects to your telescopes.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-4">
          <View className="gap-1.5">
            <Label nativeID="node-url">Server URL</Label>
            <Input
              aria-labelledby="node-url"
              value={baseUrl}
              onChangeText={handleBaseUrlChange}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="http://127.0.0.1:3780"
            />
          </View>
          <View className="gap-1.5">
            <Label nativeID="node-token">Token</Label>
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
                placeholder="Paste the token from discovery-server pair"
              />
            </View>
          </View>

          {displayedError ? (
            <Alert variant="destructive">
              <AlertTitle>Connection failed</AlertTitle>
              <AlertDescription>{displayedError}</AlertDescription>
            </Alert>
          ) : null}

          <Button disabled={busy} onPress={() => void handleConnect()}>
            <Plug size={15} color="#18181b" />
            <Text>{busy ? "Connecting..." : "Connect"}</Text>
          </Button>

          <View className="flex-row items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
            <FlaskConical size={16} color="#f59e0b" />
            <View className="flex-1">
              <Text className="text-xs font-medium text-foreground">No rig handy?</Text>
              <Text className="mt-0.5 text-xs text-muted-foreground">
                Simulate mode runs a pretend rig inside the app, with no server or equipment.
              </Text>
            </View>
            <Button variant="outline" size="sm" disabled={busy} onPress={() => void startSimulator()}>
              <Text>Try it</Text>
            </Button>
          </View>

          <View className="rounded-lg border border-border bg-muted/50 p-3">
            <Text className="text-xs font-medium text-foreground">Quick start</Text>
            <Text className="mt-1 text-xs text-muted-foreground">
              Open the one-click <Text className="font-mono text-xs">#token=</Text> URL printed by{" "}
              <Text className="font-mono text-xs">discovery-server serve</Text> or{" "}
              <Text className="font-mono text-xs">discovery-server pair</Text> (or paste the
              full connect link into either box above).
            </Text>
          </View>
        </CardContent>
      </Card>
    </View>
  );
}
