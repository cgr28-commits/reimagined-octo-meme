import { defineConfig } from "vite";

// Relative base, so the app can sit at /glasses/ on whichever host is approved.
export default defineConfig({
  base: "./",
  build: { target: "es2022", modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
});
