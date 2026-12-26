import { defineConfig, type Plugin } from "vite";

/** Folds the simulator into one self-contained page, so it can be opened from a phone with no hosting. */
const onePage: Plugin = {
  name: "one-page",
  enforce: "post",
  generateBundle(_, bundle) {
    const page = bundle["index.html"];
    if (page?.type !== "asset") return;
    let html = String(page.source).replace(/<link rel="stylesheet"[^>]*>|<script type="module"[^>]*><\/script>/g, "");
    let js = "";
    for (const [name, file] of Object.entries(bundle)) {
      if (file.type === "chunk") js += file.code;
      else if (name.endsWith(".css")) html = html.replace("</head>", () => `<style>${file.source}</style></head>`);
      if (name !== "index.html") delete bundle[name];
    }
    page.source = html.replace("</body>", () => `<script type="module">${js.replaceAll("</script", "<\\/script")}</script></body>`);
  },
};

export default defineConfig({
  root: "simulator",
  publicDir: false,
  build: { target: "es2022", outDir: "../dist-simulator", emptyOutDir: true, assetsInlineLimit: 1_000_000, modulePreload: false },
  plugins: [onePage],
});
