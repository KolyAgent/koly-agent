#!/usr/bin/env node
// Builds @kolyagent/pay and @kolyagent/sdk into publishable tarballs without changing the workspace layout.
//
// Inside the monorepo the packages export their TypeScript sources (Node strips the types). Node does not strip types
// under node_modules, so what goes to npm is compiled JavaScript plus .d.ts files. This script compiles each package
// to dist/, stages a copy with a package.json whose exports point at dist/, and runs `npm pack` there.
//
//   node scripts/pack.mjs            build and pack both, tarballs in .npm-stage/
//   node scripts/pack.mjs --publish  same, then `npm publish --access public` for each (pay first). Needs `npm login`
//                                    and the @kolyagent scope on npm.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stageRoot = join(root, ".npm-stage");
const publish = process.argv.includes("--publish");
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
// Run npm through node itself: no shell, so paths with spaces stay intact on every OS.
const npmCli = [
  process.env.npm_execpath,
  join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].find((f) => f && f.endsWith(".js") && existsSync(f));
if (!npmCli) throw new Error("npm-cli.js not found next to this node");
const npm = (args, cwd) => run(process.execPath, [npmCli, ...args], cwd);

const COMMON = {
  license: "MIT",
  homepage: "https://kolyagent.com",
  engines: { node: ">=22" },
  keywords: ["x402", "hype", "hyperliquid", "hyperevm", "elysium", "ai-agents", "pay-per-call", "mcp"],
  sideEffects: false,
};

/** "./src/foo.ts" -> { types: "./dist/foo.d.ts", default: "./dist/foo.js" } */
const distEntry = (src) => {
  const base = src.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, "");
  return { types: `${base}.d.ts`, default: `${base}.js` };
};

function stage(dir) {
  const pkgDir = join(root, "packages", dir);
  const src = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

  rmSync(join(pkgDir, "dist"), { recursive: true, force: true });
  run(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], pkgDir);

  const out = join(stageRoot, dir);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(pkgDir, "dist"), join(out, "dist"), { recursive: true });
  for (const f of ["README.md", "LICENSE"]) {
    const from = existsSync(join(pkgDir, f)) ? join(pkgDir, f) : join(root, f);
    if (existsSync(from)) cpSync(from, join(out, f));
  }

  const pkg = {
    name: src.name,
    version: src.version,
    description: src.description,
    repository: src.repository,
    bugs: src.bugs,
    type: "module",
    exports: Object.fromEntries(Object.entries(src.exports).map(([k, v]) => [k, distEntry(v)])),
    ...(src.bin ? { bin: Object.fromEntries(Object.entries(src.bin).map(([k, v]) => [k, distEntry(v).default])) } : {}),
    files: ["dist", "README.md", "LICENSE"],
    dependencies: src.dependencies,
    ...COMMON,
  };
  writeFileSync(join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  npm(["pack", "--pack-destination", stageRoot], out);
  return out;
}

// pay first: the SDK depends on it.
const staged = ["pay", "sdk"].map(stage);
if (publish) for (const dir of staged) npm(["publish", "--access", "public"], dir);
console.log(publish ? "Published." : `Tarballs in ${stageRoot}. Nothing was published.`);
