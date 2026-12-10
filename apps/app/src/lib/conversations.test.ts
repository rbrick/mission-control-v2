import { describe, expect, it } from "vite-plus/test";

import { parseConversations, titleFor } from "./conversations.ts";

describe("parseConversations", () => {
  it("keeps saved conversations and their harness session", () => {
    const raw = JSON.stringify([
      {
        id: "c-1",
        title: "Plan M31",
        updatedAt: 5,
        rigKey: "node/rig",
        session: { id: "s", key: "k" },
        messages: [
          { id: 1, role: "user", text: "Plan M31" },
          { id: 2, role: "assistant", text: "Done.", steps: ["fleet rigs"] },
        ],
      },
    ]);
    const [c] = parseConversations(raw);
    expect(c?.session).toEqual({ id: "s", key: "k" });
    expect(c?.messages).toHaveLength(2);
    expect(c?.rigKey).toBe("node/rig");
  });

  it("drops anything unreadable or empty", () => {
    expect(parseConversations("not json")).toEqual([]);
    expect(parseConversations(JSON.stringify({}))).toEqual([]);
    expect(parseConversations(JSON.stringify([{ id: "c", updatedAt: 1, messages: [{ role: "x" }] }]))).toEqual([]);
  });
});

describe("titleFor", () => {
  it("uses the first thing you asked, shortened", () => {
    expect(titleFor([{ id: 1, role: "user", text: "  Is   everything safe? " }])).toBe("Is everything safe?");
    expect(titleFor([{ id: 1, role: "user", text: "x".repeat(100) }])).toHaveLength(60);
  });
});
