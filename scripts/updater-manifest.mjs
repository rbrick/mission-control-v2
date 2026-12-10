// Writes latest.json for the desktop app's updater from the signed bundles in a release folder:
// `node scripts/updater-manifest.mjs <dir> <owner/repo> <tag> <version>`. Platforms without a
// signature are left out; with none at all, no manifest is written and the app keeps its version.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, repo, tag, version] = process.argv.slice(2);
if (!dir || !repo || !tag || !version) {
  console.error("usage: updater-manifest.mjs <dir> <owner/repo> <tag> <version>");
  process.exit(1);
}

const PLATFORMS = {
  "windows-x86_64": "discovery-desktop-windows-x64-setup.exe",
  "darwin-aarch64": "discovery-desktop-macos-arm64.app.tar.gz",
  "linux-x86_64": "discovery-desktop-linux-x64.AppImage",
};

const platforms = {};
for (const [platform, asset] of Object.entries(PLATFORMS)) {
  const sig = join(dir, `${asset}.sig`);
  if (!existsSync(join(dir, asset)) || !existsSync(sig)) continue;
  platforms[platform] = {
    signature: readFileSync(sig, "utf8").trim(),
    url: `https://github.com/${repo}/releases/download/${tag}/${asset}`,
  };
}

if (Object.keys(platforms).length === 0) {
  console.log("No signed desktop bundles; skipping latest.json.");
  process.exit(0);
}
const manifest = { version, notes: `Discovery ${version}`, pub_date: new Date().toISOString(), platforms };
writeFileSync(join(dir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`latest.json for ${Object.keys(platforms).join(", ")}`);
