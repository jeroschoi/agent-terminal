import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    proxy: { "/ws": { target: "ws://127.0.0.1:7420", ws: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
