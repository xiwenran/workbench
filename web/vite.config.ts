import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const previewApiTarget = process.env["CONTENT_WORKBENCH_PREVIEW_API_TARGET"] ?? "http://localhost:3722";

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
      "/api/conversations": {
        target: previewApiTarget,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (request) => {
            request.setHeader("Origin", new URL(previewApiTarget).origin);
          });
        }
      },
      "/api": {
        target: previewApiTarget,
        changeOrigin: true
      },
      "/health": {
        target: previewApiTarget,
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
