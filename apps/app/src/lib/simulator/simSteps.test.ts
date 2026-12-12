import { describe, expect, it } from "vite-plus/test";

import { simSteps } from "./simRig";

describe("simSteps", () => {
  it("is all pending before the sequence runs", () => {
    expect(simSteps("M42", "Ha", null).every((s) => s.state === "pending")).toBe(true);
  });

  it("walks through setup into the capture loop", () => {
    // 35s of setup, then 18 cycles of 65s and a bit.
    const steps = simSteps("NGC 7000", "Ha", (35 + 18 * 65 + 10) * 1000);
    const capture = steps.find((s) => s.total !== undefined);
    expect(steps.slice(0, 5).every((s) => s.state === "done")).toBe(true);
    expect(capture).toMatchObject({ name: "Capture Ha 60s", state: "running", completed: 18, total: 36 });
    expect(steps.at(-1)?.state).toBe("pending");
  });

  it("finishes every step", () => {
    const steps = simSteps("M42", "L", 10 * 60 * 60 * 1000);
    expect(steps.every((s) => s.state === "done")).toBe(true);
    expect(steps.find((s) => s.total)?.completed).toBe(36);
  });
});
