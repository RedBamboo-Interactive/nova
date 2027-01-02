import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { federation } from "@module-federation/vite"
import { wakeWasm } from "./wake-wasm.ts"

export default defineConfig({
  // Nova's assets live below /plugin-assets/nova/, including nested workers.
  base: "./",
  worker: {
    plugins: () => [wakeWasm()],
  },
  plugins: [
    react(),
    tailwindcss(),
    federation({
      name: "nova",
      filename: "remoteEntry.js",
      exposes: {
        ".": "./src/index.ts",
      },
      shared: {
        react: { singleton: true },
        "react/jsx-runtime": { singleton: true },
        "react-dom": { singleton: true },
        "react-dom/client": { singleton: true },
        "react-router-dom": { singleton: true },
        "@redbamboo/ui": { singleton: true, import: false },
        "@redbamboo/utility": { singleton: true, import: false },
      },
      dts: false,
    }),
  ],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  resolve: {
    dedupe: ["@xyflow/react", "react", "react-dom", "react-router-dom", "zustand"],
  },
  build: {
    target: "es2023",
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      formats: ["es"],
      fileName: () => "plugin.js",
      cssFileName: "plugin",
    },
    rollupOptions: {
      output: {
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: (info) => {
          const n = (info.names && info.names[0]) || info.name || ""
          return n.endsWith(".css") ? "plugin.css" : "assets/[name]-[hash][extname]"
        },
      },
    },
  },
})
