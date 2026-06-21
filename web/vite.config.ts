import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: __dirname,
  plugins: [react()],
  publicDir: path.join(__dirname, "public"),
  build: {
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: true
  },
  server: {
    host: "localhost",
    port: 5274,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://localhost:3722",
        changeOrigin: true
      },
      "/health": {
        target: "http://localhost:3722",
        changeOrigin: true
      }
    }
  },
  resolve: {
    alias: {
      "@core": path.resolve(__dirname, "../packages/core/src")
    }
  }
});
