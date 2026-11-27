/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// Tauri から使う前提の設定（https://v2.tauri.app/start/frontend/vite/）
export default defineConfig({
  root: "ui",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
});
