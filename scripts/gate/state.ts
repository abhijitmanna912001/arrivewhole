// Local state for the isolated Stripe gate test. Holds object ids, step
// status and observations only: never keys, secrets or card data.
//
// Durability rules:
// - Writes are atomic: write a temp file, fsync it, then rename over the old
//   file, so a crash never leaves half a JSON file.
// - One command at a time per run: a lock file is created exclusively ("wx").
//   A second command fails instead of waiting. Locks are never broken
//   automatically; `unlock` removes one only if its process is gone.
// - A corrupt or mismatched state file is an error, never silently replaced.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type Scenario = "success" | "decline";
export type StepStatus = "started" | "done" | "uncertain" | "failed";

export type StepRecord = {
  status: StepStatus;
  /** The idempotency key of the current attempt (reused on recovery). */
  idempotencyKey: string;
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  objectId?: string;
  note?: string;
};

export type MeterEventStatus = "pending" | "accepted" | "rejected" | "uncertain";

export type MeterEventRecord = {
  /** Stands in for RatedLine.id in the application. */
  identifier: string;
  /** Synthetic carton this event bills. */
  cartonId: string;
  kind: "FULL" | "REDUCED";
  timestamp: number;
  status: MeterEventStatus;
  attempts: number;
  firstAttemptAt?: string;
  lastAttemptAt?: string;
  lastError?: string;
};

export type Observation = { at: string; step: string; text: string };

export type GateState = {
  version: 1;
  runId: string;
  scenario: Scenario;
  createdAt: string;
  steps: Record<string, StepRecord>;
  ids: {
    testClockId?: string;
    customerId?: string;
    checkoutSessionId?: string;
    paymentMethodId?: string;
    subscriptionId?: string;
    invoiceId?: string;
  };
  period?: { start: number; end: number };
  meterEvents: MeterEventRecord[];
  usageMatchedAt?: string;
  closeReconciled?: boolean;
  observations: Observation[];
};

export function assertRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error("Run id must be 1 to 40 characters of a-z, 0-9 and -, starting with a letter or digit.");
  }
}

export function newGateState(runId: string, scenario: Scenario, now: Date): GateState {
  assertRunId(runId);
  return {
    version: 1,
    runId,
    scenario,
    createdAt: now.toISOString(),
    steps: {},
    ids: {},
    meterEvents: [],
    observations: [],
  };
}

export function addObservation(state: GateState, step: string, text: string, now: Date): void {
  state.observations.push({ at: now.toISOString(), step, text });
}

function isGateState(value: unknown, runId: string): value is GateState {
  const v = value as Partial<GateState> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    v.version === 1 &&
    v.runId === runId &&
    (v.scenario === "success" || v.scenario === "decline") &&
    typeof v.steps === "object" &&
    typeof v.ids === "object" &&
    Array.isArray(v.meterEvents) &&
    Array.isArray(v.observations)
  );
}

export type LockInfo = { pid: number; command: string; acquiredAt: string };

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else: treat as alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const RENAME_ATTEMPTS = 5;

export function createGateStore(dir: string) {
  function ensureDir(): void {
    mkdirSync(dir, { recursive: true });
  }

  function statePath(runId: string): string {
    assertRunId(runId);
    return join(dir, `${runId}.state.json`);
  }

  function lockPath(name: string): string {
    if (!/^[a-z0-9][a-z0-9.-]{0,60}$/.test(name)) throw new Error("Invalid lock name.");
    return join(dir, `${name}.lock`);
  }

  async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
    ensureDir();
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // On Windows a reader holding the file open can make rename fail briefly.
    for (let attempt = 1; ; attempt += 1) {
      try {
        renameSync(tmp, path);
        return;
      } catch (error) {
        if (attempt >= RENAME_ATTEMPTS) {
          try {
            unlinkSync(tmp);
          } catch {
            // Leave the temp file; the real file is untouched.
          }
          throw error;
        }
        await sleep(50 * attempt);
      }
    }
  }

  function readJson(path: string): unknown {
    return JSON.parse(readFileSync(path, "utf8"));
  }

  function inspectLock(name: string): LockInfo | null {
    const path = lockPath(name);
    if (!existsSync(path)) return null;
    try {
      return readJson(path) as LockInfo;
    } catch {
      return { pid: -1, command: "unreadable lock file", acquiredAt: "unknown" };
    }
  }

  return {
    dir,

    statePath,

    read(runId: string): GateState | null {
      const path = statePath(runId);
      if (!existsSync(path)) return null;
      let parsed: unknown;
      try {
        parsed = readJson(path);
      } catch {
        throw new Error(`State file for run ${runId} is not valid JSON. Inspect it by hand; it will not be overwritten.`);
      }
      if (!isGateState(parsed, runId)) {
        throw new Error(`State file for run ${runId} has an unexpected shape. Inspect it by hand; it will not be overwritten.`);
      }
      return parsed;
    },

    async write(state: GateState): Promise<void> {
      assertRunId(state.runId);
      await writeJsonAtomic(statePath(state.runId), state);
    },

    /** Lists run ids that have a state file (for the webhook receiver). */
    listRunIds(): string[] {
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => name.endsWith(".state.json"))
        .map((name) => name.slice(0, -".state.json".length))
        .filter((runId) => RUN_ID_PATTERN.test(runId));
    },

    readJsonFile(name: string): unknown | null {
      if (!/^[a-z0-9][a-z0-9.-]{0,80}\.json$/.test(name)) throw new Error("Invalid file name.");
      const path = join(dir, name);
      if (!existsSync(path)) return null;
      return readJson(path);
    },

    async writeJsonFile(name: string, value: unknown): Promise<void> {
      if (!/^[a-z0-9][a-z0-9.-]{0,80}\.json$/.test(name)) throw new Error("Invalid file name.");
      await writeJsonAtomic(join(dir, name), value);
    },

    inspectLock,

    /**
     * Runs `fn` while holding an exclusive lock. If another command holds it,
     * fails immediately with who holds it. The lock is removed afterwards only
     * if it is still ours.
     */
    async withLock<T>(name: string, command: string, fn: () => Promise<T>): Promise<T> {
      ensureDir();
      const path = lockPath(name);
      let fd: number;
      try {
        fd = openSync(path, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          const info = inspectLock(name);
          throw new Error(
            `Another command holds the lock "${name}" (pid ${info?.pid}, ${info?.command}, since ${info?.acquiredAt}). ` +
              "Wait for it to finish. If that process is gone, run the unlock command.",
          );
        }
        throw error;
      }
      const info: LockInfo = { pid: process.pid, command, acquiredAt: new Date().toISOString() };
      try {
        writeSync(fd, JSON.stringify(info));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        return await fn();
      } finally {
        const current = inspectLock(name);
        if (current && current.pid === process.pid && current.acquiredAt === info.acquiredAt) {
          unlinkSync(path);
        }
      }
    },

    /** Removes a lock only when the process that took it is no longer running. */
    breakStaleLock(name: string): { removed: boolean; reason: string } {
      const info = inspectLock(name);
      if (!info) return { removed: false, reason: "No lock is held." };
      if (info.pid > 0 && isProcessAlive(info.pid)) {
        return { removed: false, reason: `Process ${info.pid} (${info.command}) is still running.` };
      }
      unlinkSync(lockPath(name));
      return { removed: true, reason: `Removed a stale lock from pid ${info.pid} (${info.command}).` };
    },
  };
}

export type GateStore = ReturnType<typeof createGateStore>;
