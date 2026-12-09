import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { viteStaticCopy } from "vite-plugin-static-copy";

const cesiumSource = "node_modules/cesium/Build/Cesium";

export default defineConfig({
  plugins: [
    cloudflare(),
    // Cesium loads its web workers, widgets CSS assets and star textures at runtime
    // from CESIUM_BASE_URL, so they are copied verbatim to /cesium.
    viteStaticCopy({
      targets: ["Workers", "ThirdParty", "Assets", "Widgets"].map((dir) => ({
        src: `${cesiumSource}/${dir}`,
        dest: "cesium",
        rename: { stripBase: 4 },
      })),
    }),
  ],
  // satellite.js pulls in a WASM module that uses top-level await, which only
  // ES-module workers support.
  worker: {
    format: "es",
  },
  build: {
    chunkSizeWarningLimit: 6000,
  },
});
