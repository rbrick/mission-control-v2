import type {
  AgentLoginSession,
  AgentProviderKind,
  AgentProviderStatus,
} from "@mission-control/protocol/agents";
import { Bot, ExternalLink, RefreshCw, Send } from "lucide-react-native";
import * as React from "react";
import { Linking, View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";

export function AgentsView() {
  const { client, activeRigId } = useNode();
  const [providers, setProviders] = React.useState<ReadonlyArray<AgentProviderStatus>>([]);
  const [loading, setLoading] = React.useState(false);
  const [activeLogin, setActiveLogin] = React.useState<AgentLoginSession | null>(null);
  const [selectedAgent, setSelectedAgent] = React.useState<AgentProviderKind>("claude");
  const [promptText, setPromptText] = React.useState("");
  const [promptReply, setPromptReply] = React.useState<string | null>(null);
  const [promptBusy, setPromptBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadProviders = React.useCallback(async () => {
    if (!client) return;
    setLoading(true);
    try {
      const res = await client.listAgentProviders();
      setProviders(res.providers);
      const authed = res.providers.find((p) => p.authenticated);
      if (authed) setSelectedAgent(authed.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [client]);

  React.useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  React.useEffect(() => {
    if (!client || !activeLogin || activeLogin.state !== "pending") return;
    const timer = setInterval(() => {
      void client
        .getAgentLogin(activeLogin.id)
        .then((next) => {
          setActiveLogin(next);
          if (next.state !== "pending") {
            void loadProviders();
          }
        })
        .catch(() => undefined);
    }, 1_500);
    return () => clearInterval(timer);
  }, [client, activeLogin, loadProviders]);

  if (!client) return null;

  const startSignIn = async (provider: AgentProviderKind) => {
    setError(null);
    try {
      const session = await client.startAgentLogin(provider);
      setActiveLogin(session);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const signOut = async (provider: AgentProviderKind) => {
    setError(null);
    try {
      const res = await client.logoutAgent(provider);
      if (!res.ok && res.detail) setError(res.detail);
      await loadProviders();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const askAgent = async () => {
    if (!promptText.trim() || promptBusy) return;
    setPromptBusy(true);
    setError(null);
    try {
      const res = await client.promptAgent({
        provider: selectedAgent,
        prompt: promptText.trim(),
        ...(activeRigId ? { rigId: activeRigId } : {}),
      });
      setPromptReply(res.reply);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPromptBusy(false);
    }
  };

  return (
    <View className="gap-4">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader className="flex-row items-center justify-between gap-2 pb-3">
          <View>
            <View className="flex-row items-center gap-2">
              <Bot size={16} color="#a1a1aa" />
              <CardTitle>Local Agent Providers</CardTitle>
            </View>
            <CardDescription>
              Uses provider CLIs installed on the node machine (Claude Code, Codex, OpenCode, Gemini
              CLI).
            </CardDescription>
          </View>
          <Button variant="outline" size="sm" disabled={loading} onPress={() => void loadProviders()}>
            <RefreshCw size={13} color="#fafafa" />
            <Text>Refresh</Text>
          </Button>
        </CardHeader>
        <CardContent className="gap-3">
          {providers.map((provider) => (
            <View
              key={provider.id}
              className="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row items-center gap-2">
                  <Text className="text-sm font-semibold">{provider.name}</Text>
                  <Badge variant={provider.installed ? "outline" : "secondary"}>
                    <Text>{provider.installed ? "Installed" : "Not installed"}</Text>
                  </Badge>
                  {provider.installed ? (
                    <Badge variant={provider.authenticated ? "success" : "warning"}>
                      <Text>{provider.authenticated ? "Signed in" : "Signed out"}</Text>
                    </Badge>
                  ) : null}
                </View>
                <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                  {[
                    provider.accountLabel,
                    provider.authMethod,
                    provider.version,
                    provider.detail,
                  ]
                    .filter(Boolean)
                    .join(" · ") || provider.loginCommand}
                </Text>
              </View>

              {provider.installed ? (
                <View className="flex-row gap-2">
                  {provider.authenticated ? (
                    <Button variant="outline" size="sm" onPress={() => void signOut(provider.id)}>
                      <Text>Sign out</Text>
                    </Button>
                  ) : (
                    <Button size="sm" onPress={() => void startSignIn(provider.id)}>
                      <Text>Sign in</Text>
                    </Button>
                  )}
                </View>
              ) : null}
            </View>
          ))}

          {activeLogin ? (
            <View className="gap-2 rounded-lg border border-border bg-muted/50 p-3">
              <View className="flex-row items-center justify-between">
                <Text className="text-xs font-semibold">
                  {`Login (${activeLogin.provider}): ${activeLogin.state}`}
                </Text>
                {activeLogin.state === "pending" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => void client.cancelAgentLogin(activeLogin.id).then(setActiveLogin)}
                  >
                    <Text>Cancel</Text>
                  </Button>
                ) : null}
              </View>
              {activeLogin.loginUrl ? (
                <Button
                  variant="outline"
                  size="sm"
                  onPress={() => void Linking.openURL(activeLogin.loginUrl!)}
                >
                  <ExternalLink size={13} color="#fafafa" />
                  <Text>Open Sign-In URL</Text>
                </Button>
              ) : null}
              {activeLogin.error ? (
                <Text className="text-xs text-destructive">{activeLogin.error}</Text>
              ) : null}
              {activeLogin.output ? (
                <Text className="font-mono text-xs text-muted-foreground">
                  {activeLogin.output.trim().slice(-400)}
                </Text>
              ) : null}
            </View>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Observatory Assistant</CardTitle>
          <CardDescription>
            Ask an authenticated local agent to inspect your rig, plan tonight&apos;s target, or run
            observatory MCP tools.
          </CardDescription>
        </CardHeader>
        <CardContent className="gap-3">
          <View className="flex-row flex-wrap gap-2">
            {providers
              .filter((p) => p.installed && p.authenticated)
              .map((p) => (
                <Button
                  key={p.id}
                  variant={selectedAgent === p.id ? "default" : "outline"}
                  size="sm"
                  onPress={() => setSelectedAgent(p.id)}
                >
                  <Text>{p.name}</Text>
                </Button>
              ))}
          </View>
          <View className="gap-1.5">
            <Label>Prompt</Label>
            <View className="flex-row gap-2">
              <Input
                className="flex-1"
                value={promptText}
                onChangeText={setPromptText}
                placeholder="e.g. What is the rig status and best emission nebula above 40 deg?"
              />
              <Button disabled={promptBusy || !promptText.trim()} onPress={() => void askAgent()}>
                <Send size={13} color="#18181b" />
                <Text>{promptBusy ? "Running..." : "Ask"}</Text>
              </Button>
            </View>
          </View>

          {promptReply ? (
            <View className="rounded-lg border border-border bg-muted/30 p-3">
              <Text className="text-xs leading-relaxed text-foreground">{promptReply}</Text>
            </View>
          ) : null}
        </CardContent>
      </Card>
    </View>
  );
}
