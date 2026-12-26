import { defineConfig } from "vite";

/** The three staging pages: the app itself, the hands-on server test, and the every-feature simulator. */
export default defineConfig({
  root: "staging",
  base: "./",
  publicDir: "../public-staging",
  build: {
    target: "es2022",
    outDir: "../dist-staging",
    emptyOutDir: true,
    assetsDir: "glasses/assets",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: { app: "staging/glasses/index.html", try: "staging/glasses/try/index.html", simulator: "staging/glasses/simulator/index.html" } },
  },
});
