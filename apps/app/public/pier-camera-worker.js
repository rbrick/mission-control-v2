// Decode Annex B access units off the WebKitGTK UI thread. Use the pinned
// OpenH264 module's binary API to avoid base64 copies of uncompressed video.
async function createDecoder() {
  const response = await fetch("./openh264_wasm.wasm");
  if (!response.ok) throw new Error("OpenH264 download failed");
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {
    env: { emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: {
      clock_time_get(_clock, _precision, out) {
        new DataView(api.memory.buffer).setBigUint64(out, BigInt(Math.floor(performance.now() * 1e6)), true);
        return 0;
      },
      fd_write: () => 8,
      fd_close: () => 8,
      fd_seek: () => 8,
    },
  });
  const api = instance.exports;
  api._initialize();
  const decoder = api.ok_decoder_create();
  const size = api.ok_alloc(4);
  if (!decoder || !size) throw new Error("OpenH264 initialization failed");

  return ({ data, timestamp }) => {
    const input = api.ok_alloc(data.length);
    if (!input) throw new Error("Camera frame allocation failed");
    new Uint8Array(api.memory.buffer, input, data.length).set(data);
    let status = api.ok_decoder_decode(decoder, input, data.length, BigInt(timestamp));
    api.ok_free(input);
    // Each socket packet is a complete picture. Don't wait for the next
    // exposure to delimit it, which can take another minute.
    if (status === 0) status = api.ok_decoder_flush(decoder);
    if (status !== 1) return null;
    const ptr = api.ok_decoder_frame_blob(decoder, size);
    if (!ptr) return null;
    const memory = api.memory.buffer;
    const length = new DataView(memory).getUint32(size, true);
    const header = new DataView(memory, ptr, length);
    // HOK1 stores a 64-byte header followed by the three I420 planes.
    const field = (offset) => header.getUint32(offset, true);
    const width = field(8);
    const height = field(12);
    if (field(0) !== 0x314b4f48 || field(16) !== 1 || !width || !height ||
        width * height > 4096 * 2304 || 64 + field(40) + field(44) + field(48) > length) {
      throw new Error("Unsupported camera frame layout");
    }
    const y = new Uint8Array(memory, ptr + 64, field(40));
    const u = new Uint8Array(memory, ptr + 64 + y.length, field(44));
    const v = new Uint8Array(memory, ptr + 64 + y.length + u.length, field(48));
    const yStride = field(20), uStride = field(24), vStride = field(28);
    const pixels = new Uint8ClampedArray(width * height * 4);
    let i = 0;
    for (let row = 0; row < height; row++) {
      for (let x = 0; x < width; x++) {
        const luma = 298 * (y[row * yStride + x] - 16) + 128;
        const blue = u[(row >> 1) * uStride + (x >> 1)] - 128;
        const red = v[(row >> 1) * vStride + (x >> 1)] - 128;
        pixels[i++] = (luma + 409 * red) >> 8;
        pixels[i++] = (luma - 100 * blue - 208 * red) >> 8;
        pixels[i++] = (luma + 516 * blue) >> 8;
        pixels[i++] = 255;
      }
    }
    return { width, height, pixels };
  };
}

createDecoder().then((decode) => {
  self.onmessage = ({ data }) => {
    const frame = decode(data);
    self.postMessage(frame, frame ? [frame.pixels.buffer] : []);
  };
  self.postMessage("ready");
}).catch(() => self.postMessage("failed"));
