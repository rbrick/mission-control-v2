import type { AgentModel, AgentProviderKind, AgentProviderStatus } from "@mission-control/protocol/agents";
import { MissionControlClientError } from "@mission-control/protocol/client";
import { Check, ChevronsUpDown, Search } from "lucide-react-native";
import * as React from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Text } from "../../components/ui/text";
import { useNode } from "../../state/nodeContext";
import { HarnessIcon } from "./HarnessIcon";

export function AssistantModelPicker({
  provider,
  providers,
  model,
  disabled,
  children,
  onProvider,
  onModel,
}: {
  readonly provider: AgentProviderStatus;
  readonly providers: ReadonlyArray<AgentProviderStatus>;
  readonly model: string | undefined;
  readonly disabled: boolean;
  readonly children: (trigger: React.ReactNode) => React.ReactNode;
  readonly onProvider: (id: AgentProviderKind) => void;
  readonly onModel: (model: string | undefined) => void;
}) {
  const { server } = useNode();
  const [expanded, setExpanded] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [catalogs, setCatalogs] = React.useState<Partial<Record<AgentProviderKind, ReadonlyArray<AgentModel>>>>({});
  const [error, setError] = React.useState<string>();
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  const discover = provider.id === "codex" || provider.id === "claude" || provider.id === "antigravity";
  const catalog = catalogs[provider.id];
  React.useEffect(() => {
    setError(undefined);
    if (!server || !expanded || !discover || catalog) return;
    const controller = new AbortController();
    void server.listAgentModels(provider.id, controller.signal).then(({ models }) => {
      if (!Array.isArray(models)) {
        throw new MissionControlClientError(404, "models_route_missing", "The server did not return a model list.");
      }
      if (!controller.signal.aborted) setCatalogs((prev) => ({ ...prev, [provider.id]: models }));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof MissionControlClientError) {
        setError(cause.status === 404
          ? "This Mission Control server does not expose model discovery. Update the server and reopen the picker."
          : cause.code === "models_unavailable"
            ? cause.message
            : `The Mission Control server returned HTTP ${cause.status}.`);
      } else {
        setError("Could not reach the Mission Control server for the model list.");
      }
    });
    return () => controller.abort();
  }, [server, expanded, discover, provider.id, catalog, attempt]);

  const search = query.trim();
  const models = catalog ?? (provider.id === "gemini"
    ? ["gemini-2.5-pro", "gemini-2.5-flash"].map((id) => ({ id, name: id, description: "" }))
    : []);
  const byId = new Map(models.map((entry) => [entry.id, entry]));
  const fallbackName = byId.get("default")?.name ?? "Default model";
  const defaultDescription = byId.get("default")?.description;
  const options: { id?: string; name: string; description?: string }[] = [];
  if (!search) options.push({ name: fallbackName, ...(defaultDescription ? { description: defaultDescription } : {}) });
  if (model && !search && !byId.has(model)) options.push({ id: model, name: model });
  options.push(...models.filter((entry) => entry.id !== "default" &&
    `${entry.id} ${entry.name} ${entry.description}`.toLowerCase().includes(search.toLowerCase())));
  if (search && !byId.has(search) && /^[a-z0-9._:/@+\[\]-]{1,200}$/i.test(search) && !search.startsWith("-")) {
    options.push({ id: search, name: `Use ${search}`, description: "Custom model ID" });
  }
  const choose = (id?: string) => {
    onModel(id);
    setExpanded(false);
    setQuery("");
  };

  const selectedName = model ? byId.get(model)?.name ?? model : fallbackName;
  const trigger = (
      <Button
        variant="ghost"
        size="sm"
        className="max-w-[42%] shrink-0 gap-1.5 self-end px-1.5"
        disabled={disabled}
        accessibilityLabel={`${provider.name}, ${selectedName}. Choose harness and model`}
        accessibilityState={{ expanded }}
        onPress={() => {
          setExpanded(!expanded);
          setQuery("");
        }}
      >
        <HarnessIcon provider={provider.id} />
        <Text className="min-w-0 shrink text-xs" numberOfLines={1}>{selectedName}</Text>
        <ChevronsUpDown size={11} color="#a1a1aa" />
      </Button>
  );

  return (
    <View className="gap-2">
      {expanded && !disabled ? (
        <View className="gap-2 rounded-2xl border border-border bg-card p-2">
          <View className="flex-row items-center gap-2 px-2">
            <Search size={15} color="#a1a1aa" />
            <Input
              className="min-w-0 flex-1 border-0 bg-transparent"
              accessibilityLabel="Search models or enter a model ID"
              placeholder={provider.id === "opencode" ? "Enter provider/model ID" : "Search models or enter an ID"}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          <View className="flex-row flex-wrap gap-1 border-y border-border py-1.5">
            {providers.map((item) => (
              <Button
                key={item.id}
                variant={item.id === provider.id ? "secondary" : "ghost"}
                size="sm"
                accessibilityState={{ selected: item.id === provider.id }}
                onPress={() => {
                  onProvider(item.id);
                  setQuery("");
                }}
              >
                <HarnessIcon provider={item.id} />
                <Text>{item.name}</Text>
              </Button>
            ))}
          </View>
          {discover && !catalog && !error ? <ActivityIndicator accessibilityLabel="Loading models" /> : null}
          {error ? (
            <View className="flex-row items-center gap-2 px-2">
              <Text className="flex-1 text-xs text-muted-foreground">{error}</Text>
              <Button variant="ghost" size="sm" onPress={retry}><Text>Retry</Text></Button>
            </View>
          ) : null}
          <ScrollView className="max-h-52" keyboardShouldPersistTaps="handled">
            {options.map(({ id, name, description }) => (
              <Pressable
                key={id ?? ""}
                className={`flex-row items-center justify-between gap-2 rounded-lg px-2 py-2 web:hover:bg-muted ${id === model ? "bg-muted" : ""}`}
                accessibilityRole="button"
                accessibilityState={{ selected: id === model }}
                onPress={() => choose(id)}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm font-semibold" numberOfLines={1}>{name}</Text>
                  {description ? <Text className="text-xs text-muted-foreground" numberOfLines={2}>{description}</Text> : null}
                </View>
                {id === model ? <Check size={14} color="#a5b4fc" /> : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
      {children(trigger)}
    </View>
  );
}
