import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { expect, it } from "vite-plus/test";

it("renders a keyframe immediately and advances to a different picture after a long exposure", async () => {
  const worker = readFileSync(new URL("../../../public/pier-camera-worker.js", import.meta.url), "utf8");
  const wasm = readFileSync(createRequire(import.meta.url).resolve("@enaium/openh264-kmp/openh264_wasm.wasm"));
  const output = [];
  const self = { postMessage: (value) => output.push(value) };
  await runInNewContext(worker, { self, performance, fetch: async () => new Response(wasm) });
  expect(output.shift()).toBe("ready");
  // 64x48 x264 zerolatency, red IDR then blue P-frame. No subsequent frame
  // is available to trigger display of either access unit.
  const draw = (hex, timestamp) => {
    self.onmessage({ data: { data: Buffer.from(hex, "hex"), timestamp } });
    const frame = output.shift();
    expect(frame).toMatchObject({ width: 64, height: 48 });
    return Array.from(frame.pixels.slice(0, 4));
  };
  const red = draw("000000010910000000016764000aacb208f60220000003002000000651e244c90000000168ebc3cb22c000000165888404bffee8c9fccb2b2fe3d437b34629b349a71cc23d1d23feb907664bc821c162c1", 0);
  const blue = draw("000000010930000001419a38e781f809f014003f80fc03f505fffedaaa16", 60 * 90000);
  expect(red[0]).toBeGreaterThan(250);
  expect(red[2]).toBeLessThan(5);
  expect(blue[0]).toBeLessThan(5);
  expect(blue[2]).toBeGreaterThan(250);
});
