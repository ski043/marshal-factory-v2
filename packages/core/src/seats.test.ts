import { describe, expect, test } from "bun:test";
import { decideSeatChange, normalizeLogin, type Seat, type SeatChange, type SeatDecision } from "./seats";

const NOW = new Date("2026-12-01T00:00:00Z");
const EXPIRES = new Date("2026-12-08T00:00:00Z");
const HUBOT = { id: "480938", login: "Hubot" };

const INVITED: Seat = { state: "invited", login: "hubot", tokenHash: "hash-1", expiresAt: EXPIRES, version: 1 };
const ACTIVE: Seat = { state: "active", login: "hubot", githubId: HUBOT.id, githubLogin: "Hubot", version: 2 };
const REMOVED: Seat = { state: "removed", login: "hubot", version: 3 };

const INVITE: SeatChange = { kind: "invite", login: "hubot", ownerLogin: "octocat" };
const JOIN: SeatChange = { kind: "join", account: HUBOT, tokenHash: "hash-1" };
const REMOVE: SeatChange = { kind: "remove" };

describe("decideSeatChange", () => {
  test.each<[string, Seat | null, SeatChange, SeatDecision]>([
    ["invites a login with no seat at version 0", null, INVITE, { kind: "invite", atVersion: 0 }],
    ["re-invites an open invite, which replaces its token", INVITED, INVITE, { kind: "invite", atVersion: 1 }],
    ["re-invites a removed seat on the same stream", REMOVED, INVITE, { kind: "invite", atVersion: 3 }],
    ["refuses to invite an active member", ACTIVE, INVITE, { kind: "refuse", reason: "already_member" }],
    ["refuses to invite the owner login in any case", null, { kind: "invite", login: "octocat", ownerLogin: " OctoCat " }, { kind: "refuse", reason: "is_owner" }],
    ["joins an open invite with its token and login", INVITED, JOIN, { kind: "join", atVersion: 1, login: "hubot" }],
    ["treats a second join by the same account as done", ACTIVE, JOIN, { kind: "unchanged" }],
    ["refuses a join by another account once the seat is active", ACTIVE, { ...JOIN, account: { id: "7", login: "hubot" } }, { kind: "refuse", reason: "invite_invalid" }],
    ["refuses a join on a revoked invite", REMOVED, JOIN, { kind: "refuse", reason: "invite_invalid" }],
    ["refuses a join with no seat", null, JOIN, { kind: "refuse", reason: "invite_invalid" }],
    ["refuses a join with a replaced token", INVITED, { ...JOIN, tokenHash: "hash-0" }, { kind: "refuse", reason: "invite_invalid" }],
    ["refuses a join with no token", INVITED, { ...JOIN, tokenHash: null }, { kind: "refuse", reason: "invite_invalid" }],
    ["refuses a join from another login", INVITED, { ...JOIN, account: { id: "7", login: "someone" } }, { kind: "refuse", reason: "invite_invalid" }],
    ["revokes an open invite", INVITED, REMOVE, { kind: "remove", atVersion: 1, was: "invited" }],
    ["removes an active member", ACTIVE, REMOVE, { kind: "remove", atVersion: 2, was: "member" }],
    ["treats removing a removed seat as done", REMOVED, REMOVE, { kind: "unchanged" }],
    ["refuses to remove a login that was never invited", null, REMOVE, { kind: "refuse", reason: "not_invited" }],
    ["joins on the seat's spelling of the login, not the account's", INVITED, { ...JOIN, account: { id: HUBOT.id, login: "HUBOT" } }, { kind: "join", atVersion: 1, login: "hubot" }],
    ["joins at the seat's current version", { ...INVITED, version: 4 }, JOIN, { kind: "join", atVersion: 4, login: "hubot" }],
  ])("%s", (_name, seat, change, expected) => {
    expect(decideSeatChange(seat, change, NOW)).toEqual(expected);
  });

  test("an invite admits until its expiry and not at it", () => {
    expect(decideSeatChange(INVITED, JOIN, new Date(EXPIRES.getTime() - 1))).toEqual({ kind: "join", atVersion: 1, login: "hubot" });
    expect(decideSeatChange(INVITED, JOIN, EXPIRES)).toEqual({ kind: "refuse", reason: "invite_expired" });
  });

  test("checks the token before the expiry, so an expired link never confirms that a wrong token was close", () => {
    expect(decideSeatChange(INVITED, { ...JOIN, tokenHash: "hash-0" }, EXPIRES)).toEqual({ kind: "refuse", reason: "invite_invalid" });
  });
});

describe("normalizeLogin", () => {
  test.each([
    ["Hubot", "hubot"],
    ["  @Mona-Lisa ", "mona-lisa"],
    ["a", "a"],
    ["a".repeat(39), "a".repeat(39)],
  ])("reads %p as %p", (login, expected) => {
    expect(normalizeLogin(login)).toBe(expected);
  });

  test.each(["", "-hubot", "hubot-", "hu--bot", "hu_bot", "hu bot", "a".repeat(40), "hubot:1"])("rejects %p", (login) => {
    expect(normalizeLogin(login)).toBeNull();
  });
});
