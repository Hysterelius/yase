// Builds the plugin into dist/: main.js, manifest.json and styles.css. That is all Obsidian installs.
//
// The Resolve conflict view's diff library is built first, on its own, and goes into main.js as a
// string. It only runs when the view opens. Shiki, the WebAssembly highlighter and the bundled
// themes are left out: the view shows plain text in Obsidian's own colours.

import * as esbuild from "esbuild";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const here = import.meta.dir;
const out = join(here, "dist");
const plain = resolve(here, "src/diffs/plain-highlights.js");

const leaveOut: esbuild.Plugin = {
  name: "leave-out",
  setup(b) {
    b.onResolve({ filter: /^@pierre\/highlights$/ }, () => ({ path: plain }));
    b.onResolve({ filter: /^(shiki|@shikijs\/|@pierre\/(highlights\/|theming\/themes|theme($|\/)|patches))/ }, (a) => ({ path: a.path, namespace: "left-out" }));
    b.onLoad({ filter: /.*/, namespace: "left-out" }, () => ({
      contents: "module.exports=new Proxy({},{get(t,k){if(k==='__esModule')return true;if(k==='then')return undefined;return function(){throw new Error('not bundled')}}});",
      loader: "js",
    }));
  },
};

export async function build(opts: { minify?: boolean } = {}): Promise<{ mainBytes: number; diffsBytes: number }> {
  const minify = opts.minify ?? true;
  mkdirSync(out, { recursive: true });
  const diffs = await esbuild.build({
    entryPoints: [join(here, "src/diffs/entry.ts")],
    bundle: true, minify, write: false, format: "iife", globalName: "YaseDiffs", target: "es2020",
    plugins: [leaveOut], logLevel: "warning", legalComments: "none",
  });
  const diffsCode = diffs.outputFiles[0]!.text;
  await esbuild.build({
    entryPoints: [join(here, "src/main.ts")],
    outfile: join(out, "main.js"),
    bundle: true, minify, format: "cjs", platform: "browser", target: "es2020",
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    define: { __YASE_DIFFS__: JSON.stringify(diffsCode) },
    logLevel: "warning", legalComments: "none",
    banner: { js: "/* yase: https://github.com/Hysterelius/yase (MIT). Bundles @noble/hashes (MIT), hash-wasm (MIT), qrcode-generator (MIT), @pierre/diffs (Apache-2.0). */" },
  });
  copyFileSync(join(here, "../../manifest.json"), join(out, "manifest.json"));
  copyFileSync(join(here, "src/styles.css"), join(out, "styles.css"));
  return { mainBytes: statSync(join(out, "main.js")).size, diffsBytes: Buffer.byteLength(diffsCode) };
}

if (import.meta.main) {
  const r = await build({ minify: !Bun.argv.includes("--dev") });
  console.log(`dist/main.js ${(r.mainBytes / 1024).toFixed(0)} KB (diff view ${(r.diffsBytes / 1024).toFixed(0)} KB of it)`);
}
