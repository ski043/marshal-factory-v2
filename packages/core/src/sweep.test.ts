import { describe, expect, test } from "bun:test";
import { type SandboxOwner, SWEEP, sweepDecision } from "./sweep";

const now = new Date("2026-11-26T12:00:00Z");
const old = new Date(now.getTime() - SWEEP.unownedGraceMs);
const young = new Date(now.getTime() - SWEEP.unownedGraceMs + 1);
const none: SandboxOwner = { kind: "none" };

describe("sweepDecision", () => {
  test("a sandbox under 10 minutes old is never swept", () => {
    const owners: SandboxOwner[] = [none, { kind: "attempt", current: false, keepUntil: null }, { kind: "build", building: false }];
    for (const name of ["fx-0123456789abcdef01234567", "base_0b1f", null])
      for (const owner of owners) expect(sweepDecision({ id: "srv-x", name, createdAt: young }, owner, now), `${name} ${owner.kind}`).toEqual({ sweep: false });
  });

  test("an orphan fx- sandbox is swept", () => {
    expect(sweepDecision({ id: "srv-x", name: "fx-0123456789abcdef01234567", createdAt: old }, none, now)).toEqual({ sweep: true, reason: "orphan" });
    expect(sweepDecision({ id: "srv-x", name: "fx-0123456789abcdef01234567", createdAt: old }, { kind: "attempt", current: false, keepUntil: null }, now)).toEqual({ sweep: true, reason: "earlier_attempt" });
    const live = { kind: "attempt", current: true, attached: null, terminal: false } as const;
    expect(sweepDecision({ id: "srv-x", name: "fx-0123456789abcdef01234567", createdAt: old }, live, now), "a live job's sandbox is the reactor's").toEqual({ sweep: false });
  });

  test("an earlier attempt is kept until keepUntil and swept after", () => {
    const sandbox = { id: "srv-x", name: "fx-0123456789abcdef01234567", createdAt: old };
    const kept = (until: Date): SandboxOwner => ({ kind: "attempt", current: false, keepUntil: until });
    expect(sweepDecision(sandbox, kept(new Date(now.getTime() + 1)), now), "inside the kept window").toEqual({ sweep: false });
    expect(sweepDecision(sandbox, kept(now), now), "the window has ended").toEqual({ sweep: true, reason: "earlier_attempt" });
    expect(sweepDecision(sandbox, kept(new Date(now.getTime() - 1)), now)).toEqual({ sweep: true, reason: "earlier_attempt" });
  });

  test("a terminal job's current-attempt sandbox that no attach recorded is swept, and the recorded one is the reactor's", () => {
    const name = "fx-0123456789abcdef01234567";
    const stopped = { kind: "attempt", current: true, attached: null, terminal: true } as const;
    expect(sweepDecision({ id: "srv-x", name, createdAt: old }, stopped, now), "a run cancelled between create and sandbox.attached").toEqual({ sweep: true, reason: "unrecorded" });
    expect(sweepDecision({ id: "srv-x", name, createdAt: old }, { ...stopped, attached: "srv-other" }, now), "a second sandbox under the attempt's name").toEqual({ sweep: true, reason: "unrecorded" });
    expect(sweepDecision({ id: "srv-x", name, createdAt: old }, { ...stopped, attached: "srv-x" }, now), "a kept turn_failed sandbox is released by the reactor").toEqual({ sweep: false });
    expect(sweepDecision({ id: "srv-x", name, createdAt: young }, stopped, now)).toEqual({ sweep: false });
  });

  test("a base_ sandbox whose row is not building is swept", () => {
    expect(sweepDecision({ id: "srv-x", name: "base_0b1f", createdAt: old }, { kind: "build", building: false }, now)).toEqual({ sweep: true, reason: "build_settled" });
    expect(sweepDecision({ id: "srv-x", name: "base_0b1f", createdAt: old }, none, now)).toEqual({ sweep: true, reason: "build_settled" });
    expect(sweepDecision({ id: "srv-x", name: "base_0b1f", createdAt: old }, { kind: "build", building: true }, now)).toEqual({ sweep: false });
  });

  test("a warm_ builder is kept while its row is building and swept after", () => {
    expect(sweepDecision({ id: "srv-x", name: "warm_0b1f", createdAt: old }, { kind: "build", building: true }, now)).toEqual({ sweep: false });
    expect(sweepDecision({ id: "srv-x", name: "warm_0b1f", createdAt: old }, { kind: "build", building: false }, now)).toEqual({ sweep: true, reason: "build_settled" });
    expect(sweepDecision({ id: "srv-x", name: "warm_0b1f", createdAt: old }, none, now)).toEqual({ sweep: true, reason: "build_settled" });
  });

  test("a login_ sandbox is kept for 40 minutes and swept after", () => {
    const name = "login_grok_6f1c2a4e-1b2c-4d5e-8f90-0a1b2c3d4e5f";
    const at = (ms: number) => new Date(now.getTime() - ms);
    expect(sweepDecision({ id: "srv-x", name, createdAt: at(SWEEP.loginKeepMs - 1) }, none, now), "still inside its 40 minutes").toEqual({ sweep: false });
    expect(sweepDecision({ id: "srv-x", name, createdAt: at(SWEEP.loginKeepMs) }, none, now)).toEqual({ sweep: true, reason: "login_over" });
    expect(sweepDecision({ id: "srv-x", name, createdAt: at(SWEEP.loginKeepMs + 60_000) }, none, now)).toEqual({ sweep: true, reason: "login_over" });
    expect(SWEEP.loginKeepMs).toBe(40 * 60_000);
  });

  test("a sandbox the factory did not name is left alone", () => {
    expect(sweepDecision({ id: "srv-x", name: "someone-elses", createdAt: old }, none, now)).toEqual({ sweep: false });
    expect(sweepDecision({ id: "srv-x", name: null, createdAt: old }, none, now)).toEqual({ sweep: false });
  });
});

describe("sweepDecision for a checks sandbox", () => {
  const name = "chk-0123456789abcdef01234567";
  const at = (ageMs: number) => ({ id: "srv-c", name, createdAt: new Date(now.getTime() - ageMs) });

  test("it stays while its run may still use it, named by checks.started or not yet", () => {
    for (const owner of [none, { kind: "checks", finished: false }] as const) {
      expect(sweepDecision(at(SWEEP.unownedGraceMs), owner, now), owner.kind).toEqual({ sweep: false });
      expect(sweepDecision(at(SWEEP.checksKeepMs - 1), owner, now), owner.kind).toEqual({ sweep: false });
    }
  });

  test("it goes once its result is recorded, or once it is older than any run of runChecks can last", () => {
    expect(sweepDecision(at(SWEEP.unownedGraceMs), { kind: "checks", finished: true }, now)).toEqual({ sweep: true, reason: "checks_over" });
    expect(sweepDecision(at(SWEEP.checksKeepMs), none, now)).toEqual({ sweep: true, reason: "checks_over" });
    expect(sweepDecision(at(SWEEP.unownedGraceMs - 1), { kind: "checks", finished: true }, now), "the young grace holds for every sandbox").toEqual({ sweep: false });
  });
});
