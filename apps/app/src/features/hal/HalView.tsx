import { MessageSquare, Plus, Trash2 } from "lucide-react-native";
import * as React from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { StatusDot } from "../../components/StatusPill";
import { Button } from "../../components/ui/button";
import { Text } from "../../components/ui/text";
import {
  deleteConversation,
  listConversations,
  subscribeConversations,
  type SavedConversation,
} from "../../lib/conversations";
import { ago, currentTarget, rigActivity } from "../../lib/rigStatus";
import { cn } from "../../lib/utils";
import type { FleetRig } from "../../state/useFleetStatus";
import { AssistantPanel, type AssistantRequest } from "../assistant/AssistantPanel";
import { NightChips, useTonight, whatItsDoing } from "../fleet/FleetView";

/** Which conversation the HAL page shows: a saved one by id, or a new one. `n` forces a fresh start. */
export interface HalChat {
  readonly id: string | null;
  readonly n: number;
}

/** Show the list beside the chat from this width; below it the list is a toggle. */
const LIST_MIN = 760;
/** Show the "Right now" rig column from this width. */
const RAIL_MIN = 1180;

function useConversations(): ReadonlyArray<SavedConversation> {
  return React.useSyncExternalStore(subscribeConversations, listConversations, listConversations);
}

function greeting(now = new Date()) {
  const hour = now.getHours();
  return hour < 5 ? "Clear skies." : hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening.";
}

function Scroll({ children, className }: { readonly children: React.ReactNode; readonly className?: string }) {
  return Platform.OS === "web" ? (
    <div style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto", overscrollBehaviorY: "contain" }}>
      <View className={className}>{children}</View>
    </div>
  ) : (
    <ScrollView className="min-h-0 flex-1" contentContainerClassName={className}>
      {children}
    </ScrollView>
  );
}

function ConversationList({
  conversations,
  activeId,
  onSelect,
  onNew,
}: {
  readonly conversations: ReadonlyArray<SavedConversation>;
  readonly activeId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onNew: () => void;
}) {
  return (
    <View className="min-h-0 flex-1 gap-3 py-4">
      <View className="px-3">
        <Button variant="outline" size="sm" onPress={onNew}>
          <Plus size={13} color="#a1a1aa" />
          <Text>New conversation</Text>
        </Button>
      </View>
      <Scroll className="gap-0.5 px-3">
        {conversations.length === 0 ? (
          <Text className="px-2.5 py-2 text-xs text-muted-foreground">
            Conversations you have with HAL are kept on this device.
          </Text>
        ) : (
          conversations.map((c) => (
            <Pressable
              key={c.id}
              onPress={() => onSelect(c.id)}
              className={cn(
                "group flex-row items-start gap-2 rounded-lg px-2.5 py-2 web:hover:bg-muted",
                c.id === activeId && "bg-muted",
              )}
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm" numberOfLines={1}>
                  {c.title}
                </Text>
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {[c.scopeLabel && c.rigKey ? c.scopeLabel : "All rigs", ago(new Date(c.updatedAt).toISOString())].join(" · ")}
                </Text>
              </View>
              <Pressable
                accessibilityLabel={`Delete "${c.title}"`}
                onPress={() => deleteConversation(c.id)}
                className="rounded p-1 opacity-0 group-hover:opacity-100 web:hover:bg-background"
              >
                <Trash2 size={12} color="#71717a" />
              </Pressable>
            </Pressable>
          ))
        )}
      </Scroll>
    </View>
  );
}

function RightNow({ rigs, onOpenRig }: { readonly rigs: ReadonlyArray<FleetRig>; readonly onOpenRig: (rig: FleetRig) => void }) {
  return (
    <View className="min-h-0 flex-1 gap-3 py-4">
      <Text className="px-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Right now</Text>
      <Scroll className="gap-2 px-3">
        {rigs.map((rig) => {
          const activity = rigActivity(rig.status, rig.error);
          const online = !rig.error && rig.status?.control.state === "online";
          return (
            <Pressable
              key={rig.key}
              onPress={() => onOpenRig(rig)}
              className="gap-1 rounded-xl border border-border bg-card p-3 web:hover:border-zinc-600"
            >
              <View className="flex-row items-center gap-2">
                <StatusDot tone={activity.tone} />
                <Text className="flex-1 text-sm font-medium" numberOfLines={1}>
                  {rig.name}
                </Text>
                {rig.provider ? (
                  <Text className="rounded border border-border px-1.5 text-[10px] font-medium uppercase text-muted-foreground">
                    {rig.provider}
                  </Text>
                ) : null}
              </View>
              <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                {online ? whatItsDoing(rig.status, currentTarget(rig.status)) : activity.label}
              </Text>
            </Pressable>
          );
        })}
      </Scroll>
    </View>
  );
}

/** The empty chat: a greeting with tonight's sky, so there's something to ask about. */
function Greeting({ rigs }: { readonly rigs: ReadonlyArray<FleetRig> }) {
  const { sky } = useTonight(rigs);
  const imaging = rigs.filter((rig) => rig.status?.sequence?.running).length;
  return (
    <View className="gap-3 pt-6">
      <Text className="text-2xl font-bold tracking-tight">{greeting()}</Text>
      <NightChips sky={sky} imaging={imaging} total={rigs.length} />
      <Text className="text-sm leading-relaxed text-muted-foreground">
        Ask about any rig, or tell one what to do. HAL can read every rig, pick and frame targets, build a plan
        and run equipment, whether the rig runs NINA, ASCOM or INDI.
      </Text>
    </View>
  );
}

/** HAL as its own page: past conversations, the chat, and what every rig is doing. */
export function HalView({
  width,
  rigs,
  chat,
  request,
  onChat,
  onRequestHandled,
  onOpenRig,
  onOpenSettings,
}: {
  readonly width: number;
  readonly rigs: ReadonlyArray<FleetRig>;
  readonly chat: HalChat;
  readonly request: AssistantRequest | undefined;
  readonly onChat: (chat: HalChat) => void;
  readonly onRequestHandled: () => void;
  readonly onOpenRig: (rig: FleetRig) => void;
  readonly onOpenSettings: () => void;
}) {
  const conversations = useConversations();
  const [listOpen, setListOpen] = React.useState(false);
  const showList = width >= LIST_MIN;
  const showRail = width >= RAIL_MIN && rigs.length > 0;
  // Read once per selection: the chat owns the conversation while it's open.
  const conversation = React.useMemo(
    () => (chat.id ? listConversations().find((c) => c.id === chat.id) : undefined),
    [chat.id, chat.n],
  );
  const select = (id: string) => {
    setListOpen(false);
    onChat({ id, n: chat.n + 1 });
  };
  const startNew = () => {
    setListOpen(false);
    onChat({ id: null, n: chat.n + 1 });
  };
  const list = (
    <ConversationList conversations={conversations} activeId={chat.id} onSelect={select} onNew={startNew} />
  );

  return (
    <View className="min-h-0 flex-1 flex-row">
      {showList ? <View className="w-64 border-r border-border">{list}</View> : null}
      <View className="min-h-0 min-w-0 flex-1">
        {showList ? null : (
          <View className="flex-row items-center justify-between border-b border-border px-3 py-2">
            <Button variant="ghost" size="sm" onPress={() => setListOpen((open) => !open)}>
              <MessageSquare size={13} color="#a1a1aa" />
              <Text>{listOpen ? "Back to chat" : "Conversations"}</Text>
            </Button>
            <Button variant="ghost" size="sm" onPress={startNew}>
              <Plus size={13} color="#a1a1aa" />
              <Text>New</Text>
            </Button>
          </View>
        )}
        {listOpen && !showList ? (
          list
        ) : (
          <View className="mx-auto min-h-0 w-full max-w-3xl flex-1">
            <AssistantPanel
              key={`${chat.id ?? "new"}-${chat.n}`}
              variant="page"
              open
              rigKey={conversation?.rigKey}
              scopeLabel={conversation?.scopeLabel ?? "your rigs"}
              conversation={conversation}
              request={request}
              onRequestHandled={onRequestHandled}
              onClose={() => undefined}
              onOpenSettings={onOpenSettings}
              emptyState={<Greeting rigs={rigs} />}
            />
          </View>
        )}
      </View>
      {showRail ? (
        <View className="w-72 border-l border-border">
          <RightNow rigs={rigs} onOpenRig={onOpenRig} />
        </View>
      ) : null}
    </View>
  );
}
