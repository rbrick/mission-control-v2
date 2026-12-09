// Stamps a release version into every crate and the desktop app: `node scripts/stamp-version.mjs 1.2.3`.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error(`Expected a version like 1.2.3, got: ${version}`);
  process.exit(1);
}

for (const path of ["crates/node/Cargo.toml", "crates/server/Cargo.toml", "apps/desktop/src-tauri/Cargo.toml"]) {
  const src = readFileSync(path, "utf8");
  writeFileSync(path, src.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`));
}

const conf = "apps/desktop/src-tauri/tauri.conf.json";
const json = JSON.parse(readFileSync(conf, "utf8"));
json.version = version;
writeFileSync(conf, `${JSON.stringify(json, null, 2)}\n`);
