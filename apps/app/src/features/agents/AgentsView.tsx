import type {
  AgentLoginSession,
  AgentProviderKind,
  AgentProviderStatus,
} from "@mission-control/protocol/agents";
import { Bot, ExternalLink, RefreshCw } from "lucide-react-native";
import * as React from "react";
import { Linking, View } from "react-native";

import { Alert, AlertDescription } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";
import { AgentChat } from "./AgentChat";

export function AgentsView({
  draft,
}: {
  readonly draft?: { readonly text: string; readonly nonce: number } | undefined;
}) {
  const { server: client } = useNode();
  const [providers, setProviders] = React.useState<ReadonlyArray<AgentProviderStatus>>([]);
  const [loading, setLoading] = React.useState(false);
  const [activeLogin, setActiveLogin] = React.useState<AgentLoginSession | null>(null);
  const [selectedAgent, setSelectedAgent] = React.useState<AgentProviderKind>("claude");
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

  const signedIn = providers.filter((p) => p.installed && p.authenticated);
  const chatProvider = signedIn.find((p) => p.id === selectedAgent) ?? signedIn[0];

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
              Uses provider CLIs installed on your Mission Control server (Claude Code, Codex, OpenCode, Gemini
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
                    <>
                      <Button
                        variant={chatProvider?.id === provider.id ? "default" : "outline"}
                        size="sm"
                        onPress={() => setSelectedAgent(provider.id)}
                      >
                        <Text>{chatProvider?.id === provider.id ? "Chatting" : "Chat"}</Text>
                      </Button>
                      <Button variant="outline" size="sm" onPress={() => void signOut(provider.id)}>
                        <Text>Sign out</Text>
                      </Button>
                    </>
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

      <AgentChat
        provider={chatProvider?.id}
        providerName={chatProvider?.name}
        draft={draft}
      />
    </View>
  );
}
