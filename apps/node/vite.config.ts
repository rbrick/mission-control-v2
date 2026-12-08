import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";

export default mergeConfig(
  baseConfig,
  defineConfig({
    pack: {
      entry: ["src/bin.ts"],
      outDir: "dist",
      clean: true,
      sourcemap: true,
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      deps: {
        alwaysBundle: (id: string) =>
          !id.startsWith("node:") && id !== "bufferutil" && id !== "utf-8-validate",
        neverBundle: ["bufferutil", "utf-8-validate"],
        onlyBundle: false,
      },
    },
  }),
);
