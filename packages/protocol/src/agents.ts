import * as Schema from "effect/Schema";

export const AgentProviderKind = Schema.Literals(["claude", "codex", "opencode", "gemini"]);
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
