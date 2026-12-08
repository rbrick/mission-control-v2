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
import { useNode } from "../../state/nodeContext";

export function ConnectCard() {
  const { suggestedOriginUrl, connect } = useNode();
  const [baseUrl, setBaseUrl] = React.useState(
    () => suggestedOriginUrl ?? "http://127.0.0.1:3790",
  );
  const [token, setToken] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (suggestedOriginUrl) {
      setBaseUrl(suggestedOriginUrl);
    }
  }, [suggestedOriginUrl]);

  const handleConnect = async () => {
    if (!baseUrl.trim() || !token.trim()) {
      setError("Enter both the Node URL and your Bearer token.");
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
            <CardTitle>Connect to Observatory Node</CardTitle>
          </View>
          <CardDescription>
            Connect to a running Mission Control Node (NINA, ASCOM Alpaca, or INDI) over LAN or
            Tailscale.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-4">
          <View className="gap-1.5">
            <Label nativeID="node-url">Node URL</Label>
            <Input
              aria-labelledby="node-url"
              value={baseUrl}
              onChangeText={setBaseUrl}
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
                onChangeText={setToken}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Paste token from mission-control-node"
              />
            </View>
          </View>

          {error ? (
            <Alert variant="destructive">
              <AlertTitle>Connection failed</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <Button disabled={busy} onPress={() => void handleConnect()}>
            <Plug size={15} color="#18181b" />
            <Text>{busy ? "Connecting..." : "Connect Node"}</Text>
          </Button>

          <View className="rounded-lg border border-border bg-muted/50 p-3">
            <Text className="text-xs font-medium text-foreground">Quick start</Text>
            <Text className="mt-1 text-xs text-muted-foreground">
              Run <Text className="font-mono text-xs">mission-control-node serve</Text> on your
              observatory PC and copy the printed bearer token (or run{" "}
              <Text className="font-mono text-xs">mission-control-node token</Text>).
            </Text>
          </View>
        </CardContent>
      </Card>
    </View>
  );
}
