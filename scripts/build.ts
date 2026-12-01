import { access, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const tsc = path.join(root, "node_modules/typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "--noEmit", "-p", "tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});
execFileSync(process.execPath, [tsc, "-p", "tsconfig.server.json"], {
  cwd: root,
  stdio: "inherit",
});
await build({ configFile: path.join(root, "vite.config.ts") });
for (const filename of [
  "dist/client/index.html",
  "dist/server/src/server.js",
  "dist/server/api/index.js",
])
  await access(path.join(root, filename));
JSON.parse(await readFile(path.join(root, "vercel.json"), "utf8"));
console.log("Built the strictly typed React dashboard and Node.js backend.");
