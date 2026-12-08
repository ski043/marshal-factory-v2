import { describe, expect, test } from "bun:test";
import { ACTIONS, ActorId, actorOf, can, externalName, githubActor, linearActor, parseActor, principalOf } from "./actors";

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

  test("a GitHub user with no factory account is github:<numeric id>/<login>, and parses back to both", () => {
    const longest = githubActor(Number("9".repeat(15)), "a".repeat(64));
    expect(longest.length).toBeLessThanOrEqual(100);
    expect(parseActor(githubActor(583231, "octo-cat"))).toEqual({ kind: "github", id: 583231, login: "octo-cat" });
    expect(() => githubActor(1, "has space")).toThrow();
    expect(parseActor(githubActor(583231, "jan_acme")), "an enterprise managed user's login carries an underscore").toEqual({ kind: "github", id: 583231, login: "jan_acme" });
    expect(() => githubActor(1, "a".repeat(65))).toThrow();
    expect(ActorId.safeParse("github:octocat").success, "the numeric id is required").toBe(false);
    expect(parseActor("github:octocat"), "a legacy login never reads as a GitHub actor").toEqual({ kind: "legacy", login: "github:octocat" });
  });

  test("a Linear user with no factory account is linear:<uuid>/<slug of the name>, fits an event's by, and shows as <name> (Linear)", () => {
    const id = "2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10";
    expect(linearActor(id, "Jan Marshal")).toBe(`linear:${id}/Jan-Marshal` as ActorId);
    expect(parseActor(linearActor(id, "Jan Marshal"))).toEqual({ kind: "linear", id, name: "Jan-Marshal" });
    expect(externalName(parseActor(linearActor(id, "Jan Marshal")))).toBe("Jan-Marshal (Linear)");
    expect(linearActor(id, "  Zoë  O'Brien!  "), "everything outside the slug alphabet becomes one dash").toBe(`linear:${id}/Zo-O-Brien` as ActorId);
    expect(linearActor(id, "李雷"), "a name with no slug characters keeps the id").toBe(`linear:${id}/user` as ActorId);
    expect(linearActor(id, "x".repeat(200)).length).toBeLessThanOrEqual(100);
    expect(ActorId.safeParse(`linear:${id.toUpperCase()}/jan`).success, "Linear ids are lowercase").toBe(false);
    expect(parseActor("linear:jan"), "a legacy login never reads as a Linear actor").toEqual({ kind: "legacy", login: "linear:jan" });
    expect(externalName(parseActor(githubActor(583231, "octo-cat")))).toBe("@octo-cat");
    expect(externalName(parseActor(actorOf("u1")))).toBeNull();
  });

  test("a principal carries the user's actor id, not the login", () => {
    expect(principalOf({ id: "u1", githubLogin: "octocat" }, "member")).toEqual({ id: "u1", actor: "user:u1" as ActorId, login: "octocat", role: "member" });
  });
});
