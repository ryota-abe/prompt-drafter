/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// 画面（Webview）のビルド。拡張から読み込むので、ファイル名にハッシュを付けない
export default defineConfig({
  root: "ui",
  base: "./",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    outDir: "../dist/webview",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
  test: {
    root: ".",
    include: ["ui/src/**/*.test.ts", "ext/**/*.test.ts"],
  },
});
