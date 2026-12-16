import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import fs from "fs";

const sivkitLocalPath = path.resolve(__dirname, "../../sivkit/typescript/src");
const sivkitDev = fs.existsSync(sivkitLocalPath);
const chatUiLocalPath = path.resolve(__dirname, "../../chat-ui/src");
const chatUiDev = fs.existsSync(chatUiLocalPath);

export default defineConfig({
  root: "src",
  publicDir: "../public",
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, "../server/triage_tree_server/_web_app_dist"),
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5174,
    ...(sivkitDev || chatUiDev ? { fs: { allow: [path.resolve(__dirname, "../..")] } } : {}),
  },
  resolve: {
    alias: {
      ...(sivkitDev ? { sivkit: sivkitLocalPath } : {}),
      ...(chatUiDev
        ? {
            "@misli/chat-ui/styles.css": `${chatUiLocalPath}/styles.css`,
            "@misli/chat-ui": `${chatUiLocalPath}/index.ts`,
            marked: path.resolve(__dirname, "../node_modules/marked"),
            katex: path.resolve(__dirname, "../node_modules/katex"),
          }
        : {}),
    },
    dedupe: ["react", "react-dom"],
  },
});
