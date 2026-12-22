/**
 * kind=session — run a scheduled task in a FRESH pi process.
 *
 * Why: a prompt job is injected into whichever session happens to be open, so
 * it shares that session's context and model and waits for it to be idle. A
 * session job starts `pi -p` instead: new session, its own cwd (so the
 * project's AGENTS.md / extensions of that folder apply) and its own model.
 * The process is detached, so it survives the session that launched it.
 *
 * One run per job at a time: a small state file records the live process. A
 * run past its deadline is stopped by the next tick of any open session. The
 * job counts as running until its whole process group is gone: pi can outlive
 * the sh wrapper that started it by many minutes (12-15: a run recorded as
 * ended posted 22 minutes later, beside the run that had replaced it).
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PrivilegeTier } from "./types.js";

/** Set in the child: the runId of the fire this process exists for. */
export const CHILD_RUN_ENV = "PI_SCHEDULE_CHILD_RUN";
/** Set in the child: the tier to enforce for that fire. */
export const CHILD_TIER_ENV = "PI_SCHEDULE_CHILD_TIER";

export interface SessionRun {
  pid: number;
  runId: string;
  name: string;
  startedAt: number;
  deadline: number;
  log: string;
  /** When the overdue run was sent SIGTERM. */
  stoppedAt?: number;
  /** The wrapper died by a signal while pi, in the same group, went on. */
  orphaned?: boolean;
}

/** An overdue run that is still there this long after SIGTERM gets SIGKILL. */
export const STOP_GRACE_MS = 20_000;

function stateFile(dir: string, jobId: string): string {
  return join(dir, `${jobId}.json`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Is any process of the run's group left? (The detached wrapper leads the group.) */
const groupAlive = (pid: number): boolean => alive(-pid);

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

function readRun(file: string): SessionRun | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionRun;
  } catch {
    return null;
  }
}

/** The job's still-running session, or null. An overdue one is stopped, and counts as running until it is gone. */
export function runningSession(
  dir: string,
  jobId: string,
  now: number = Date.now(),
): SessionRun | null {
  const file = stateFile(dir, jobId);
  const run = readRun(file);
  if (!run) return null;
  if (!Number.isInteger(run.pid) || run.pid <= 1) {
    rmSync(file, { force: true });
    return null;
  }
  // Once the wrapper is gone the group only counts for a run known to have been cut off: after a normal end
  // a stray background process must not hold the job.
  if (alive(run.pid) || ((run.orphaned || run.stoppedAt) && groupAlive(run.pid))) {
    if (now < run.deadline) return run;
    if (run.stoppedAt === undefined) {
      run.stoppedAt = now;
      writeFileSync(file, JSON.stringify(run));
      signalGroup(run.pid, "SIGTERM");
      report(dir, [run.name ?? jobId, "error", "timeout", run.log]);
    } else if (now - run.stoppedAt >= STOP_GRACE_MS) {
      signalGroup(run.pid, "SIGKILL");
    }
    return run;
  }
  rmSync(file, { force: true });
  return null;
}

/** "~/x" and project-relative paths → absolute. */
export function resolveSessionCwd(cwd: string | undefined, root: string): string {
  if (!cwd) return root;
  if (cwd === "~" || cwd.startsWith("~/")) return join(homedir(), cwd.slice(1));
  return resolve(root, cwd);
}

/** A failed session job is run again after these delays; the fourth failure in a row is final. */
export const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];

/**
 * Optional report hook: `<sessions dir>/../on-session-exit <job name> <ok|retry|error> <exit code|timeout> <log file>`.
 * `retry` = this run failed and another attempt is scheduled; `error` = the last attempt failed.
 * A fresh session cannot speak in the chat that scheduled it, so this is where
 * its result goes (e.g. a script that sends the log to Telegram). The hook is
 * run by the detached wrapper itself, so it still reports when the launching
 * session is gone.
 */
function hookPath(dir: string): string {
  return process.env["PI_SCHEDULE_SESSION_HOOK"] || join(dir, "..", "on-session-exit");
}

function report(dir: string, args: string[]): void {
  const hook = hookPath(dir);
  if (!existsSync(hook)) return;
  try {
    const h = spawn(hook, args, { detached: true, stdio: "ignore" });
    h.on("error", () => {});
    h.unref();
  } catch {
    // reporting is best-effort
  }
}

/** sh wrapper: run pi ($0 "$@"), then the report hook, keep pi's exit code. */
const WRAPPER =
  '"$0" "$@"; c=$?; if [ -x "$PI_SCHEDULE_HOOK" ]; then if [ "$c" -eq 0 ]; then s=ok; ' +
  'elif [ "${PI_SCHEDULE_ATTEMPT:-1}" -lt "${PI_SCHEDULE_ATTEMPTS:-1}" ]; then s=retry; else s=error; fi; ' +
  '"$PI_SCHEDULE_HOOK" "$PI_SCHEDULE_JOB_NAME" "$s" "$c" "$PI_SCHEDULE_LOG" >/dev/null 2>&1; fi; exit "$c"';

/** The session a `keep` job goes on in: the id in <jobId>.session, or a new one when there is none or the last run
 *  asked for a new one (<jobId>.rotate, written by `touch "$PI_SCHEDULE_ROTATE"`). */
export function keptSessionId(dir: string, jobId: string): string {
  const file = join(dir, `${jobId}.session`), rotate = join(dir, `${jobId}.rotate`);
  mkdirSync(dir, { recursive: true });
  if (existsSync(file) && !existsSync(rotate)) {
    const id = readFileSync(file, "utf8").trim();
    if (id) return id;
  }
  const id = randomUUID();
  writeFileSync(file, id + "\n");
  rmSync(rotate, { force: true });
  return id;
}

/** A `when` check: true when the job has nothing to do (the command exits non-zero or fails to run). */
export function nothingToDo(when: string, cwd: string): { skip: boolean; why: string } {
  const r = spawnSync("/bin/sh", ["-c", when], { cwd, encoding: "utf8", timeout: 120_000 });
  const why = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").pop()?.slice(0, 200) ?? "";
  return { skip: r.status !== 0, why: why || `exit ${r.status}` };
}

export function startSession(opts: {
  dir: string;
  jobId: string;
  runId: string;
  name: string;
  body: string;
  cwd: string;
  model?: string;
  tools?: string;
  keep?: boolean;
  tier: PrivilegeTier;
  /** 1-based attempt number and how many attempts there are in all (1 = no retry). */
  attempt?: number;
  attempts?: number;
  timeoutMs: number;
  onExit: (code: number | null, run: SessionRun) => void;
}): SessionRun {
  mkdirSync(opts.dir, { recursive: true });
  // shortcut: logs are never pruned, add rotation when the folder gets large.
  const log = join(opts.dir, `${opts.jobId}.${opts.runId}.log`);
  const fd = openSync(log, "a");
  const kept = opts.keep ? keptSessionId(opts.dir, opts.jobId) : undefined;
  const args = kept ? ["-p", "--session-id", kept, "--name", opts.name] : ["-p", "--name", `${opts.name} ${opts.runId}`];
  if (opts.model) args.push("--model", opts.model);
  if (opts.tools) args.push("--tools", opts.tools);
  // ~/.pi-schedule/session-footer.md, when it exists, is added to every session job's prompt: one place for a rule
  // all jobs share (what to report, in which form) instead of a copy in each job.
  const footer = join(opts.dir, "..", "session-footer.md");
  args.push(existsSync(footer) ? `${opts.body}\n\n${readFileSync(footer, "utf8").trim()}` : opts.body);

  let child;
  try {
    child = spawn("/bin/sh", ["-c", WRAPPER, process.env["PI_SCHEDULE_PI_BIN"] || "pi", ...args], {
      cwd: opts.cwd,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: {
        ...process.env,
        [CHILD_RUN_ENV]: opts.runId,
        [CHILD_TIER_ENV]: opts.tier,
        PI_SCHEDULE_HOOK: hookPath(opts.dir),
        PI_SCHEDULE_JOB_NAME: opts.name,
        PI_SCHEDULE_ATTEMPT: String(opts.attempt ?? 1),
        PI_SCHEDULE_ATTEMPTS: String(opts.attempts ?? 1),
        PI_SCHEDULE_LOG: log,
        PI_SCHEDULE_ROTATE: join(opts.dir, `${opts.jobId}.rotate`),
      },
    });
  } finally {
    closeSync(fd);
  }
  child.on("error", () => {
    // spawn failures also surface as pid === undefined below
  });
  if (child.pid === undefined) {
    throw new Error(
      `could not start pi for session job (cwd ${opts.cwd}); set PI_SCHEDULE_PI_BIN if pi is not on PATH`,
    );
  }

  const now = Date.now();
  const run: SessionRun = {
    pid: child.pid,
    runId: opts.runId,
    name: opts.name,
    startedAt: now,
    deadline: now + opts.timeoutMs,
    log,
  };
  const file = stateFile(opts.dir, opts.jobId);
  writeFileSync(file, JSON.stringify(run));
  const finish = (code: number | null) => {
    // only our own record: a newer run of the job may have written its own
    if (readRun(file)?.runId === run.runId) rmSync(file, { force: true });
    opts.onExit(code, run);
  };
  child.on("exit", (code) => {
    if (code !== null || !groupAlive(run.pid)) return finish(code);
    const current = readRun(file);
    if (current?.runId === run.runId) writeFileSync(file, JSON.stringify({ ...current, orphaned: true }));
    const poll = setInterval(() => {
      if (groupAlive(run.pid)) return;
      clearInterval(poll);
      finish(code);
    }, 1_000);
    poll.unref();
  });
  child.unref();
  return run;
}
