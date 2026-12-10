import { defineConfig } from "vite";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  // Library builds otherwise leave React's environment check to the consumer.
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist",
    emptyOutDir: false, // Node output and local-data/ share this directory.
    lib: {
      entry: "panel/connection.tsx",
      formats: ["es"],
      fileName: "panel-connection",
      cssFileName: "panel-connection",
    },
  },
});