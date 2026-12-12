const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");

const workspaceRoot = path.resolve(__dirname, "../..");

/** @type {import("expo/metro-config").MetroConfig} */
const config = getDefaultConfig(__dirname);

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver = {
  ...config.resolver,
  nodeModulesPaths: [
    path.resolve(__dirname, "node_modules"),
    path.resolve(workspaceRoot, "node_modules"),
  ],
};

module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  polyfills: { rem: 14 },
});

// Expo serves public/ in development and copies it into the embedded web build.
// Keep the decoder out of the main bundle and load it only on Linux desktop.
const fs = require("node:fs");
const decoderDir = path.dirname(require.resolve("@enaium/openh264-kmp/package.json"));
for (const file of ["openh264_wasm.wasm", "LICENSE"]) {
  const target = file === "LICENSE" ? "openh264-LICENSE.txt" : file;
  fs.copyFileSync(path.join(decoderDir, file), path.join(__dirname, "public", target));
}
