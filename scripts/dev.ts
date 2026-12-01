import { spawn, type ChildProcess } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
let child: ChildProcess | undefined;
let restarting = false;
let stopping = false;
let pending = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const watchers: FSWatcher[] = [];

function start(): void {
  child = spawn(
    process.execPath,
    ["--import", "tsx", "--env-file-if-exists=.env.local", "src/server.ts"],
    { cwd: root, stdio: "inherit" },
  );
  child.on("error", () =>
    console.error(
      "The local server could not start. Check your Node.js version.",
    ),
  );
  child.on("exit", (code) => {
    if (!stopping && !restarting && code)
      console.error(
        "The server stopped. Fix the configuration or source; the watcher restarts it when either changes.",
      );
  });
}
function restart(): void {
  if (stopping || restarting) return;
  pending = false;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    start();
    return;
  }
  restarting = true;
  console.log("Restarting Nonchalant after a source or environment change…");
  child.once("exit", () => {
    restarting = false;
    if (!stopping) {
      start();
      if (pending) queueRestart();
    }
  });
  child.kill("SIGTERM");
}
function queueRestart(): void {
  pending = true;
  clearTimeout(timer);
  timer = setTimeout(restart, 180);
}

const clientBuild = await build({
  configFile: path.join(root, "vite.config.ts"),
  build: { watch: {} },
});
if (Array.isArray(clientBuild) || !("on" in clientBuild))
  throw new Error("The React build watcher could not start.");
const clientWatcher = clientBuild;
await new Promise<void>((resolve, reject) => {
  let ready = false;
  clientWatcher.on("event", (event) => {
    if (event.code === "ERROR") {
      if (!ready) reject(event.error);
      else
        console.error(
          "The React dashboard could not rebuild. Fix the TypeScript/TSX source and save again.",
        );
    }
    if (event.code === "END" && !ready) {
      ready = true;
      resolve();
    }
  });
});

watchers.push(watch(path.join(root, "src"), { recursive: true }, queueRestart));
watchers.push(
  watch(root, (_event, filename) => {
    if (filename?.toString() === ".env.local") queueRestart();
  }),
);
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  watchers.forEach((watcher) => watcher.close());
  await clientWatcher.close();
  child?.kill("SIGTERM");
}
process.on("SIGINT", () => {
  void stop();
});
process.on("SIGTERM", () => {
  void stop();
});
start();
