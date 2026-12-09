import * as Schema from "effect/Schema";

export const AgentProviderKind = Schema.Literals(["claude", "codex", "opencode", "gemini", "antigravity"]);
export type AgentProviderKind = typeof AgentProviderKind.Type;

export const AgentProviderStatus = Schema.Struct({
  id: AgentProviderKind,
  name: Schema.String,
  installed: Schema.Boolean,
  executablePath: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  authenticated: Schema.Boolean,
  accountLabel: Schema.optionalKey(Schema.String),
  authMethod: Schema.optionalKey(Schema.String),
  loginCommand: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});
export type AgentProviderStatus = typeof AgentProviderStatus.Type;

export interface AgentModel {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export const AgentLoginSessionState = Schema.Literals([
  "pending",
  "succeeded",
  "failed",
  "canceled",
]);
export type AgentLoginSessionState = typeof AgentLoginSessionState.Type;

export const AgentLoginSession = Schema.Struct({
  id: Schema.String,
  provider: AgentProviderKind,
  state: AgentLoginSessionState,
  loginUrl: Schema.optionalKey(Schema.String),
  output: Schema.String,
  startedAt: Schema.String,
  finishedAt: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
export type AgentLoginSession = typeof AgentLoginSession.Type;

export const AgentChatTurn = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
});
export type AgentChatTurn = typeof AgentChatTurn.Type;

export const AgentPromptRequest = Schema.Struct({
  provider: AgentProviderKind,
  prompt: Schema.Trim.check(Schema.isMinLength(1)),
  model: Schema.optionalKey(Schema.String),
  rigId: Schema.optionalKey(Schema.String),
  /** The provider's conversation id from an earlier reply, to continue that conversation. */
  sessionId: Schema.optionalKey(Schema.String),
  /** Earlier turns, for providers whose CLI cannot resume a conversation by id. */
  history: Schema.optionalKey(Schema.Array(AgentChatTurn)),
});
export type AgentPromptRequest = typeof AgentPromptRequest.Type;

export const AgentPromptResponse = Schema.Struct({
  provider: AgentProviderKind,
  reply: Schema.String,
  durationMs: Schema.Number,
  sessionId: Schema.optionalKey(Schema.String),
});
export type AgentPromptResponse = typeof AgentPromptResponse.Type;

/** One line of `POST /api/agents/prompt/stream` (NDJSON). */
export const AgentStreamEvent = Schema.Union([
  /** Reply text as it is written; text before a tool call may be superseded by `done`. */
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("tool"), name: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("done"),
    reply: Schema.String,
    sessionId: Schema.optionalKey(Schema.String),
    durationMs: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
export type AgentStreamEvent = typeof AgentStreamEvent.Type;

/**
 * Splits NDJSON text into complete events, returning the unfinished tail to prepend to the next
 * chunk. Lines that aren't JSON objects are skipped.
 */
export const parseAgentStreamChunk = (
  buffered: string,
): { readonly events: AgentStreamEvent[]; readonly rest: string } => {
  const lines = buffered.split("\n");
  const rest = lines.pop() ?? "";
  const events: AgentStreamEvent[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null && "type" in value) {
        events.push(value as AgentStreamEvent);
      }
    } catch {
      // A partial or foreign line; the stream keeps going.
    }
  }
  return { events, rest };
};

/** Short label for a tool call, e.g. "mcp__mission-control__mc_observatory_status" -> "observatory status". */
export const agentToolLabel = (name: string) =>
  name
    .replace(/^mcp__[^_]+(?:-[^_]+)*__/, "")
    .replace(/^mcp_mission-control_/, "")
    .replace(/^mc_/, "")
    .replace(/_/g, " ");
