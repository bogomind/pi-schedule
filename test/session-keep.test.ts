import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keptSessionId, nothingToDo } from "../src/session.js";

describe("keep: one session across fires until the run asks for a new one", () => {
  it("reuses the id, and starts a new one after the rotate file", () => {
    const dir = mkdtempSync(join(tmpdir(), "keep-"));
    const a = keptSessionId(dir, "job1");
    expect(keptSessionId(dir, "job1")).toBe(a);
    writeFileSync(join(dir, "job1.rotate"), "");
    const b = keptSessionId(dir, "job1");
    expect(b).not.toBe(a);
    expect(existsSync(join(dir, "job1.rotate"))).toBe(false);
    expect(keptSessionId(dir, "job1")).toBe(b);
    expect(keptSessionId(dir, "job2")).not.toBe(b);
  });
});

describe("when: a shell check decides whether a session starts", () => {
  it("skips on a non-zero exit and says why", () => {
    expect(nothingToDo("true", tmpdir()).skip).toBe(false);
    const w = nothingToDo("echo no slot free; exit 1", tmpdir());
    expect(w.skip).toBe(true);
    expect(w.why).toBe("no slot free");
  });
});
