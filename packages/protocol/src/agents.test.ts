import { describe, expect, it } from "@effect/vitest";

import { agentToolLabel, parseAgentStreamChunk } from "./agents.ts";

describe("agent stream parsing", () => {
  it("keeps a partial line for the next chunk", () => {
    const first = parseAgentStreamChunk('{"type":"text","text":"M4"}\n{"type":"to');
    expect(first.events).toEqual([{ type: "text", text: "M4" }]);
    const second = parseAgentStreamChunk(`${first.rest}ol","name":"x"}\nnot json\n`);
    expect(second.events).toEqual([{ type: "tool", name: "x" }]);
    expect(second.rest).toBe("");
  });

  it("labels MCP tool names readably", () => {
    expect(agentToolLabel("mcp__mission-control__mc_observatory_status")).toBe("observatory status");
    expect(agentToolLabel("WebSearch")).toBe("WebSearch");
  });
});
