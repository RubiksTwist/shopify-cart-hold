import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPTS_DIR, "../../../..");
export const WORKER_DIR = path.join(REPO_ROOT, "hold-worker");
export const RUNS_DIR = path.join(REPO_ROOT, "verification", "runs");
export const STATE_ROOT = path.join(os.tmpdir(), "verify-fusetron-hold");

export const STOREFRONT = "https://www.fusetronsound.com";
export const PROXY = `${STOREFRONT}/apps/hold-reservation`;
export const DEPLOYED_WORKER = "https://fusetron-hold-test.orders-84e.workers.dev";
export const D1_NAME = "fusetronsound";

// R is tagged `on-hold` and goes through the reservation flow. N is an ordinary record.
export const FIXTURES = {
  R: { handle: "jliat-the-nature-of-nature", variant: "45762820669659", title: "JLIAT - The Nature Of Nature", cents: 1400 },
  R2: { handle: "gate", variant: "45065195421915", title: "GATE - The Numbers", cents: 2300 },
  N: { handle: "instant-instant", variant: "51235592077531", title: "INSTANT - Instant", cents: 3400 },
};

export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
}

export function newRunDir(name) {
  const base = path.join(RUNS_DIR, `${stamp()}-${name}`);
  let dir = base;
  for (let n = 2; fs.existsSync(dir); n += 1) dir = `${base}-${n}`;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Runs the repo's pinned Wrangler without a shell, so SQL quoting survives on Windows.
export function wrangler(args, { env } = {}) {
  const bin = path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: WORKER_DIR,
    encoding: "utf8",
    env: { ...process.env, CI: "true", ...env },
    maxBuffer: 32 * 1024 * 1024,
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function d1Query(sql, { local } = {}) {
  const where = local ? ["--local", "--persist-to", local] : ["--remote"];
  const r = wrangler(["d1", "execute", D1_NAME, ...where, "--json", "--command", sql]);
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n") };
  try {
    return { ok: true, rows: JSON.parse(r.stdout)[0].results };
  } catch {
    return { ok: false, error: `Unparseable wrangler output: ${r.stdout.slice(0, 300)}` };
  }
}

export async function getJson(url, init) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), ...init });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 500); }
  return { status: res.status, body };
}

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { flags[key] = next; i += 1; } else flags[key] = true;
  }
  return { positional, flags };
}

export function makeReport(dir) {
  const checks = [];
  return {
    checks,
    check(name, pass, observed) {
      checks.push({ name, pass: Boolean(pass), observed });
      console.log(`${pass ? "PASS" : "FAIL"}  ${name}${observed === undefined ? "" : `  ${JSON.stringify(observed)}`}`);
      return Boolean(pass);
    },
    write(extra = {}) {
      const failed = checks.filter((c) => !c.pass).length;
      const summary = { at: new Date().toISOString(), passed: checks.length - failed, failed, checks, ...extra };
      if (dir) fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2));
      return summary;
    },
  };
}
