#!/usr/bin/env node
// Local hold Worker on its own port and its own D1 directory.
// Usage: node local-worker.mjs start|status|stop [--port 8791]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { STATE_ROOT, WORKER_DIR, d1Query, getJson, newRunDir, parseArgs, wrangler } from "./lib.mjs";

const { positional, flags } = parseArgs(process.argv.slice(2));
const command = positional[0];
const port = Number(flags.port || 8791);
const state = path.join(STATE_ROOT, `local-${port}`);
const d1Dir = path.join(state, "d1");
const pidFile = path.join(state, "wrangler.pid");
const logFile = path.join(state, "wrangler-dev.log");
const base = `http://127.0.0.1:${port}`;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readPid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0);

async function ready() {
  const health = await getJson(`${base}/health`).catch(() => ({ status: 0 }));
  if (health.status !== 200 || health.body?.ok !== true) return { ok: false, why: "health not ok", health };
  const tables = d1Query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('holds','hold_events')", { local: d1Dir });
  if (!tables.ok || tables.rows.length !== 2) return { ok: false, why: "D1 tables missing", tables };
  return { ok: true };
}

if (command === "start") {
  const pid = readPid();
  if (pid && alive(pid)) { console.log(`Already running: pid ${pid} at ${base}. Run stop first.`); process.exit(1); }
  fs.rmSync(state, { recursive: true, force: true });
  fs.mkdirSync(state, { recursive: true });
  const migrate = wrangler(["d1", "migrations", "apply", "fusetronsound", "--local", "--persist-to", d1Dir]);
  if (!migrate.ok) { console.error(migrate.stderr || migrate.stdout); process.exit(1); }
  const out = fs.openSync(logFile, "a");
  const bin = path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const child = spawn(process.execPath, [bin, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", d1Dir, "--show-interactive-dev-session=false"], {
    cwd: WORKER_DIR, detached: true, windowsHide: true, stdio: ["ignore", out, out], env: { ...process.env, CI: "true" },
  });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await ready();
    if (r.ok) { console.log(`READY ${base} pid ${child.pid} d1 ${d1Dir}`); process.exit(0); }
    if (!alive(child.pid)) break;
  }
  console.error(`Not ready after 60s. Log: ${logFile}`);
  process.exit(1);
}

if (command === "status") {
  const pid = readPid();
  const r = await ready();
  console.log(JSON.stringify({ base, pid, pidAlive: Boolean(pid && alive(pid)), ...r, log: logFile }, null, 2));
  process.exit(r.ok && pid && alive(pid) ? 0 : 1);
}

if (command === "stop") {
  const pid = readPid();
  if (pid && alive(pid)) {
    if (process.platform === "win32") spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }).on("exit", finish);
    else { try { process.kill(-pid, "SIGTERM"); } catch { process.kill(pid, "SIGTERM"); } finish(); }
  } else finish();
  function finish() {
    if (fs.existsSync(logFile)) {
      const dir = newRunDir(`local-worker-${port}`);
      fs.copyFileSync(logFile, path.join(dir, "wrangler-dev.log"));
      console.log(`Log kept at ${dir}`);
    }
    setTimeout(() => {
      fs.rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      console.log(`Stopped pid ${pid || "none"}; removed ${state}`);
    }, 1000);
  }
} else if (!["start", "status"].includes(command)) {
  console.error("Usage: node local-worker.mjs start|status|stop [--port 8791]");
  process.exit(2);
}
