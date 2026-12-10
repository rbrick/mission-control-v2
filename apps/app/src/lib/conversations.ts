import type { AgentChatTurn } from "@discovery/protocol/agents";

export interface SavedMessage extends AgentChatTurn {
  readonly id: number;
  /** Tools the agent used on the way to this reply, in order. */
  readonly steps?: ReadonlyArray<string>;
}

/** A HAL conversation kept on this device, so it can be picked up again later. */
export interface SavedConversation {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  /** The rig it was about, when it started on a rig page. */
  readonly rigKey?: string | undefined;
  readonly scopeLabel?: string | undefined;
  /** The harness session to continue, and the provider/model/rig it belongs to. */
  readonly session?: { readonly id: string; readonly key: string } | undefined;
  readonly messages: ReadonlyArray<SavedMessage>;
}

const KEY = "discovery_conversations_v1";
const MAX_CONVERSATIONS = 60;
const TITLE_LENGTH = 60;

let cache: ReadonlyArray<SavedConversation> | null = null;
const listeners = new Set<() => void>();

const isMessage = (value: unknown): value is SavedMessage => {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return typeof m.id === "number" && (m.role === "user" || m.role === "assistant") && typeof m.text === "string";
};

export function parseConversations(raw: string | null): ReadonlyArray<SavedConversation> {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): SavedConversation[] => {
      if (typeof item !== "object" || item === null) return [];
      const c = item as Record<string, unknown>;
      if (typeof c.id !== "string" || typeof c.updatedAt !== "number" || !Array.isArray(c.messages)) return [];
      const messages = c.messages.filter(isMessage);
      if (messages.length === 0) return [];
      const session = c.session as { id?: unknown; key?: unknown } | undefined;
      return [
        {
          id: c.id,
          title: typeof c.title === "string" ? c.title : titleFor(messages),
          updatedAt: c.updatedAt,
          rigKey: typeof c.rigKey === "string" ? c.rigKey : undefined,
          scopeLabel: typeof c.scopeLabel === "string" ? c.scopeLabel : undefined,
          session:
            session && typeof session.id === "string" && typeof session.key === "string"
              ? { id: session.id, key: session.key }
              : undefined,
          messages,
        },
      ];
    });
  } catch {
    return [];
  }
}

export function titleFor(messages: ReadonlyArray<SavedMessage>): string {
  const first = messages.find((m) => m.role === "user")?.text.trim().replace(/\s+/g, " ") ?? "New conversation";
  return first.length > TITLE_LENGTH ? `${first.slice(0, TITLE_LENGTH - 1)}…` : first;
}

export function newConversationId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Saved conversations, newest first. */
export function listConversations(): ReadonlyArray<SavedConversation> {
  if (cache === null) {
    try {
      cache = parseConversations(globalThis.localStorage?.getItem(KEY) ?? null);
    } catch {
      cache = [];
    }
  }
  return cache;
}

function write(next: ReadonlyArray<SavedConversation>) {
  cache = [...next].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(cache));
  } catch {
    // Quota or blocked storage: keep the in-memory copy for this session.
  }
  for (const listener of listeners) listener();
}

export function saveConversation(conversation: SavedConversation): void {
  if (conversation.messages.length === 0) return;
  write([conversation, ...listConversations().filter((c) => c.id !== conversation.id)]);
}

export function deleteConversation(id: string): void {
  write(listConversations().filter((c) => c.id !== id));
}

export function subscribeConversations(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
