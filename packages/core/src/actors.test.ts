import { describe, expect, test } from "bun:test";
import { ACTIONS, ActorId, actorOf, can, parseActor, principalOf } from "./actors";

describe("actors", () => {
  test("a bare login parses as legacy, user:<id> as user, and can(member, change_settings) is false", () => {
    expect(parseActor("octocat")).toEqual({ kind: "legacy", login: "octocat" });
    expect(parseActor("user:Xy3_k-9")).toEqual({ kind: "user", id: "Xy3_k-9" });
    expect(parseActor("factory")).toEqual({ kind: "factory" });
    expect(can("member", "change_settings")).toBe(false);
    expect(can("member", "manage_members")).toBe(false);
    expect(can("member", "force_hand_back")).toBe(false);
    expect(can("member", "steer")).toBe(true);
    expect(ACTIONS.every((action) => can("owner", action))).toBe(true);
  });

  test("an actor id is a user id or the factory, and fits the catalog's 100-character name", () => {
    expect(actorOf("a".repeat(64))).toBe(`user:${"a".repeat(64)}` as ActorId);
    expect(() => actorOf("a".repeat(65))).toThrow();
    expect(() => actorOf("has space")).toThrow();
    expect(ActorId.safeParse("octocat").success).toBe(false);
    expect(ActorId.safeParse("user:").success).toBe(false);
  });

  test("a principal carries the user's actor id, not the login", () => {
    expect(principalOf({ id: "u1", githubLogin: "octocat" }, "member")).toEqual({ id: "u1", actor: "user:u1" as ActorId, login: "octocat", role: "member" });
  });
});
