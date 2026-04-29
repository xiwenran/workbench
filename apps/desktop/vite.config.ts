import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(currentDir),
  base: "./",  // 打包后用相对路径，兼容 Electron file:// 协议
  plugins: [react()],
  publicDir: path.resolve(currentDir, "public"),
  build: {
    outDir: path.resolve(currentDir, "../../dist/apps/desktop/renderer"),
    emptyOutDir: true
  },
  server: {
    host: "localhost",
    port: 5273,
    strictPort: true,
    fs: {
      allow: [path.resolve(currentDir, "../..")]
    }
  },
  resolve: {
    alias: {
      "@core": path.resolve(currentDir, "../../packages/core/src"),
      "@sdk": path.resolve(currentDir, "../../packages/extension-sdk/src")
    }
  }
});
