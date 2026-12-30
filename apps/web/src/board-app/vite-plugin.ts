import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, type Plugin, type Rollup } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";
import {
  STUDIO_MODULES_PATH,
  STUDIO_MODULES_VERSION,
} from "../studio-modules/messages";

const appDir = fileURLToPath(new URL(".", import.meta.url));
const srcDir = join(appDir, "..");
/** With `board-app`, the shared `BOARD_APP_ASSET` that the API links to. */
const assetsPath = `${STUDIO_MODULES_PATH}/${STUDIO_MODULES_VERSION}`;

/** Modules the board imports that need Studio's shell, its session or its event
 *  stream, and what the app has in their place. */
const STAND_INS: Record<string, string> = {
  "components/chat/image-lightbox.tsx": "stand-ins.tsx",
  "components/chat/store/hooks.tsx": "stand-ins.tsx",
  "components/markdown-editor/upload-controls.tsx": "stand-ins.tsx",
  "components/markdown-editor/use-file-upload.ts": "stand-ins.tsx",
  "components/repository-import-picker.tsx": "stand-ins.tsx",
  "components/stored-image.tsx": "stand-ins.tsx",
  "hooks/create-sse-subscription.ts": "changes.ts",
  "hooks/use-automations.ts": "automations.ts",
  "layouts/shell-layout.tsx": "stand-ins.tsx",
  "layouts/task-board/task-dialog.tsx": "card-page.tsx",
  "layouts/task-board/task-thread-sheet.tsx": "stand-ins.tsx",
  "lib/auth-client.ts": "stand-ins.tsx",
  "lib/posthog-client.ts": "stand-ins.tsx",
  // Only preloaded by the board, for the conversation it opens.
  "routes/thread-session/route.tsx": "stand-ins.tsx",
  "sdk/lib/studio-url.ts": "studio-url.ts",
};

const standIns: Plugin = {
  name: "board-app-stand-ins",
  enforce: "pre",
  async resolveId(source, importer, options) {
    // The app's own files import the originals.
    if (!importer || importer.startsWith(appDir)) return null;
    if (!source.startsWith("@/") && !source.startsWith(".")) return null;
    const original = await this.resolve(source, importer, {
      ...options,
      skipSelf: true,
    });
    const standIn = original && STAND_INS[relative(srcDir, original.id)];
    return standIn ? join(appDir, standIn) : original;
  },
};

async function bundleBoardApp(
  define: Record<string, unknown> | undefined,
): Promise<Rollup.RollupOutput["output"]> {
  const result = await build({
    configFile: false,
    root: join(srcDir, ".."),
    base: "./",
    publicDir: false,
    logLevel: "warn",
    define,
    plugins: [
      standIns,
      react({ babel: { plugins: ["babel-plugin-react-compiler"] } }),
      tailwindcss(),
      tsconfigPaths({ root: "." }),
    ],
    build: {
      write: false,
      sourcemap: false,
      cssCodeSplit: false,
      modulePreload: false,
      chunkSizeWarningLimit: 5_000,
      rollupOptions: {
        input: join(appDir, "main.tsx"),
        output: {
          format: "es",
          inlineDynamicImports: true,
          entryFileNames: "board-app.js",
          assetFileNames: ({ names }) =>
            names.some((name) => name.endsWith(".css"))
              ? "board-app.css"
              : "[name]-[hash][extname]",
        },
      },
    },
  });
  if (!("output" in result)) throw new Error("board app: no bundle");
  return result.output;
}

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

/**
 * The task board's MCP app as one script and one style, which its page loads
 * from Studio's origin, beside `studioModules` in vite.config.ts. One script,
 * because a page stays open across deploys, and a chunk it asked for later
 * would be gone.
 */
export function boardApp(): Plugin {
  let define: Record<string, unknown> | undefined;
  return {
    name: "board-app",
    configResolved(config) {
      define = config.define;
    },
    configureServer(server) {
      let bundle: ReturnType<typeof bundleBoardApp> | undefined;
      server.watcher.on("change", () => {
        bundle = undefined;
      });
      server.middlewares.use(assetsPath, async (req, res, next) => {
        const name = (req.url ?? "").slice(1).split("?")[0] ?? "";
        if (name.startsWith("board-app.")) bundle ??= bundleBoardApp(define);
        const file = (await bundle)?.find(({ fileName }) => fileName === name);
        if (!file) {
          next();
          return;
        }
        res.setHeader(
          "content-type",
          CONTENT_TYPES[extname(name)] ?? "application/octet-stream",
        );
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("cache-control", "no-cache");
        res.end(file.type === "chunk" ? file.code : file.source);
      });
    },
    async generateBundle() {
      for (const file of await bundleBoardApp(define)) {
        this.emitFile({
          type: "asset",
          fileName: `${assetsPath.slice(1)}/${file.fileName}`,
          source: file.type === "chunk" ? file.code : file.source,
        });
      }
    },
  };
}
