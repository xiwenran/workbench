import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, "..");
const version = JSON.parse(readFileSync(path.join(workspaceRoot, "package.json"), "utf8")).version as string;
let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: workspaceRoot, encoding: "utf8" }).trim();
} catch {
  // 非 Git 构建明确标记来源，避免伪造提交号。
}
const previewApiTarget = process.env["CONTENT_WORKBENCH_PREVIEW_API_TARGET"] ?? "http://localhost:3722";

export default defineConfig({
  root: __dirname,
  define: { __APP_VERSION__: JSON.stringify(`${version} (${commit})`) },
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
