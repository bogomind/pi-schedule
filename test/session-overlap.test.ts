import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runningSession, startSession, STOP_GRACE_MS, type SessionRun } from "../src/session.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(25);
  }
}

const started: number[] = [];
afterEach(() => {
  delete process.env["PI_SCHEDULE_PI_BIN"];
  for (const pid of started.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // gone
    }
  }
});

/** A stand-in for pi: runs `script`, writes `up` once it is running. */
function start(dir: string, script: string, runId = "r1", timeoutMs = 60_000) {
  const bin = join(dir, `pi-${runId}`);
  writeFileSync(bin, `#!/bin/bash\n${script}\n`);
  chmodSync(bin, 0o755);
  process.env["PI_SCHEDULE_PI_BIN"] = bin;
  const exits: Array<number | null> = [];
  const run = startSession({
    dir: join(dir, "sessions"), jobId: "job", runId, name: "job", body: "x", cwd: dir, tier: "read_only", timeoutMs,
    onExit: (code) => exits.push(code),
  });
  started.push(run.pid);
  return { run, exits, dir: join(dir, "sessions") };
}
const IGNORES_TERM = `trap '' TERM; touch up; for i in $(seq 600); do sleep 0.1; done`;

describe("one run at a time holds until the run's processes are gone", () => {
  it("pi outliving its wrapper keeps the job running, and the run ends once, when pi does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovl-"));
    const s = start(dir, `touch up; while [ ! -e stop ]; do sleep 0.1; done`);
    await until(() => existsSync(join(dir, "up")));
    process.kill(s.run.pid, "SIGKILL"); // the wrapper alone
    await until(() => (JSON.parse(readFileSync(join(s.dir, "job.json"), "utf8")) as SessionRun).orphaned === true);
    expect(runningSession(s.dir, "job")?.runId).toBe("r1");
    expect(s.exits).toEqual([]);
    writeFileSync(join(dir, "stop"), "");
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([null]);
    expect(runningSession(s.dir, "job")).toBeNull();
  }, 15_000);

  it("an overdue run blocks the next one until it is gone, and is killed after the grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovl-"));
    const s = start(dir, IGNORES_TERM, "r1", 1_000);
    await until(() => existsSync(join(dir, "up")));
    const late = Date.now() + 5_000;
    expect(runningSession(s.dir, "job", late)?.runId).toBe("r1"); // SIGTERM; pi ignores it
    await sleep(300);
    expect(runningSession(s.dir, "job", late + STOP_GRACE_MS - 1)?.runId).toBe("r1");
    expect(s.exits).toEqual([]);
    expect(runningSession(s.dir, "job", late + STOP_GRACE_MS)?.runId).toBe("r1"); // SIGKILL
    await until(() => runningSession(s.dir, "job", late + STOP_GRACE_MS) === null);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([null]);
  }, 15_000);

  it("a run that ends does not remove the record of a newer one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovl-"));
    const s = start(dir, `touch up; while [ ! -e stop ]; do sleep 0.05; done`);
    await until(() => existsSync(join(dir, "up")));
    const file = join(s.dir, "job.json");
    writeFileSync(file, JSON.stringify({ ...s.run, runId: "r2" }));
    writeFileSync(join(dir, "stop"), "");
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([0]);
    expect((JSON.parse(readFileSync(file, "utf8")) as SessionRun).runId).toBe("r2");
  }, 15_000);

  it("a background process left by a normal end does not hold the job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovl-"));
    const s = start(dir, `sleep 30 & exit 0`);
    await until(() => s.exits.length > 0);
    expect(s.exits).toEqual([0]);
    expect(runningSession(s.dir, "job")).toBeNull();
  }, 15_000);
});
