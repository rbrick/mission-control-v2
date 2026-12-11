import { describe, expect, it } from "vite-plus/test";

import { HAND_MOVE_TIMEOUT_MS, SimRig } from "./simRig";
import { isSimulatorConnection, simulatedServerClient, SIMULATOR_URL } from "./simServer";

const RIG = { id: "simulator", name: "Simulated Rig" };

function rig(random = () => 0.5) {
  let t = 1_700_000_000_000;
  const sim = new SimRig({ now: () => t, random });
  return {
    sim,
    later: (ms: number) => {
      t += ms;
    },
  };
}

describe("SimRig", () => {
  it("unparks and parks over time", () => {
    const { sim, later } = rig();
    expect(sim.status(RIG).mount?.parked).toBe(true);
    expect(sim.mount("unpark").ok).toBe(true);
    later(1_000);
    expect(sim.status(RIG).mount?.parked).toBe(true);
    later(1_500);
    expect(sim.status(RIG).mount).toMatchObject({ parked: false, tracking: true, slewing: false });
    sim.mount("park");
    expect(sim.status(RIG).mount?.slewing).toBe(true);
    later(60_000);
    expect(sim.status(RIG).mount).toMatchObject({ parked: true, tracking: false });
  });

  it("cools gradually and can't beat its floor", () => {
    const { sim, later } = rig();
    sim.equipment({ target: "camera", action: "cool", temperatureC: -10 });
    later(10_000);
    expect(sim.status(RIG).camera?.temperatureC).toBe(9);
    later(100_000);
    expect(sim.status(RIG).camera).toMatchObject({ temperatureC: -10, coolerOn: true });
    sim.equipment({ target: "camera", action: "cool", temperatureC: -50 });
    later(500_000);
    expect(sim.status(RIG).camera).toMatchObject({ temperatureC: -26, coolerPowerPct: 100 });
  });

  it("stops a hand move when the heartbeats stop", () => {
    const { sim, later } = rig();
    expect(sim.equipment({ target: "mountMove", direction: "north" }).ok).toBe(false);
    sim.mount("unpark");
    later(3_000);
    sim.status(RIG);
    expect(sim.equipment({ target: "mountMove", direction: "east" }).ok).toBe(true);
    expect(sim.status(RIG).mount?.slewing).toBe(true);
    later(HAND_MOVE_TIMEOUT_MS + 100);
    expect(sim.status(RIG).mount?.slewing).toBe(false);
  });

  it("moves the filter wheel and runs a sequence", () => {
    const { sim, later } = rig();
    sim.equipment({ target: "filterWheel", action: "select", filter: "Ha" });
    expect(sim.status(RIG)).toMatchObject({ currentFilter: "L", filterMoving: true });
    later(2_000);
    expect(sim.status(RIG)).toMatchObject({ currentFilter: "Ha", filterMoving: false });
    sim.runSequence("start");
    expect(sim.status(RIG).sequence?.running).toBe(true);
    expect(sim.status(RIG).camera?.exposing).toBe(true);
  });

  it("refuses commands for disconnected devices", () => {
    const { sim, later } = rig();
    sim.equipment({ target: "device", kind: "camera", action: "disconnect" });
    later(2_000);
    const result = sim.equipment({ target: "camera", action: "cool", temperatureC: -10 });
    expect(result).toEqual({ ok: false, detail: "The camera is not connected." });
  });

  it("fails on purpose at the set rate", () => {
    const refuse = rig(() => 0.1);
    refuse.sim.failRate = 0.4;
    expect(refuse.sim.equipment({ target: "filterWheel", action: "select", filter: "Ha" }).ok).toBe(false);

    const stall = rig(() => 0.3);
    stall.sim.failRate = 0.4;
    expect(stall.sim.equipment({ target: "filterWheel", action: "select", filter: "Ha" }).ok).toBe(true);
    stall.later(5_000);
    expect(stall.sim.status(RIG).currentFilter).toBe("L");
  });
});

describe("simulated server", () => {
  it("offers one reachable rig PC whose rig answers", async () => {
    expect(isSimulatorConnection({ baseUrl: SIMULATOR_URL })).toBe(true);
    const server = simulatedServerClient();
    const { nodes } = await server.listNodes();
    expect(nodes).toHaveLength(1);
    const status = await server.rig(nodes[0]!.id).status();
    expect(status).toMatchObject({ provider: "simulator", control: { state: "online" } });
  });
});
