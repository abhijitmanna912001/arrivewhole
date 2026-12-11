// Static guards that keep the isolated Stripe gate out of the application.
// They read source files only: no Stripe, no network, no database.
//
// - Application runtime code (app/, components/, lib/, modules/, proxy.ts)
//   never imports gate tooling (scripts/), so the local replay command and
//   the file-based gate state can never run inside the app.
// - The local replay marker header exists only in gate tooling. A local
//   replay is a re-POST of a captured delivery to the local receiver; it is
//   not a Stripe redelivery and must never be treated as one by the app.
// - assessCollection (an observation read from Stripe's API) is used only by
//   gate tooling, never by application code that changes status.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const APP_RUNTIME_DIRS = ["app", "components", "lib", "modules"];
const APP_RUNTIME_FILES = ["proxy.ts", "middleware.ts"];
const SKIP_DIRS = new Set(["node_modules", "generated", ".next"]);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (SOURCE.test(name)) out.push(path);
  }
}

function appRuntimeSources(): { file: string; text: string }[] {
  const files: string[] = [];
  for (const dir of APP_RUNTIME_DIRS) {
    const path = join(ROOT, dir);
    if (existsSync(path)) walk(path, files);
  }
  for (const file of APP_RUNTIME_FILES) {
    const path = join(ROOT, file);
    if (existsSync(path)) files.push(path);
  }
  return files
    .filter((file) => !/\.test\.[cm]?[jt]sx?$/.test(file))
    .map((file) => ({ file: relative(ROOT, file).split(sep).join("/"), text: readFileSync(file, "utf8") }));
}

const IMPORT_FROM_SCRIPTS = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:@\/scripts\/|(?:\.\.?\/)+scripts\/)/;

describe("gate isolation", () => {
  const sources = appRuntimeSources();

  it("finds the application sources it guards", () => {
    expect(sources.some((s) => s.file.startsWith("modules/"))).toBe(true);
    expect(sources.some((s) => s.file.startsWith("app/"))).toBe(true);
  });

  it("application runtime code never imports gate tooling from scripts/", () => {
    expect(sources.filter((s) => IMPORT_FROM_SCRIPTS.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it("the local replay command and its marker header exist only in gate tooling", () => {
    const offenders = sources.filter((s) => /replay-local|x-arrivewhole-local-replay|cmdReplayLocal/.test(s.text));
    expect(offenders.map((s) => s.file)).toEqual([]);
  });

  it("assessCollection is used only by gate tooling, never by application code", () => {
    const offenders = sources.filter(
      (s) => s.file !== "modules/billing/reconcile.ts" && /\bassessCollection\b/.test(s.text),
    );
    expect(offenders.map((s) => s.file)).toEqual([]);
  });

  it("the replay command labels itself a local replay, not a Stripe redelivery", () => {
    const gate = readFileSync(join(ROOT, "scripts", "stripe-gate.ts"), "utf8");
    expect(gate).toContain("LOCAL REPLAY of a captured delivery to the local receiver. This is NOT a Stripe redelivery.");
    expect(gate).toMatch(/fetch\(`http:\/\/127\.0\.0\.1:\$\{RECEIVER_PORT\}\/webhook`/);
  });
});
