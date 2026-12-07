import { describe, expect, test } from "bun:test";
import type { Seat } from "./seats";
import { decideSignIn, describeRefusal, type GitHubAccount, type OwnerBinding, type SignInInput } from "./sign-in";

const OCTOCAT: GitHubAccount = { id: "583231", login: "octocat" };
const HUBOT: GitHubAccount = { id: "480938", login: "Hubot" };
const BOUND: OwnerBinding = { githubId: "583231", githubLogin: "octocat" };
const OWNER = { kind: "allow", role: "owner" } as const;
const NOW = new Date("2026-12-01T00:00:00Z");
const NO_SEAT = { seat: null, presentedTokenHash: null, now: NOW };

const EXPIRES = new Date("2026-12-08T00:00:00Z");
const INVITED: Seat = { state: "invited", login: "hubot", tokenHash: "hash-1", expiresAt: EXPIRES, version: 1 };
const ACTIVE: Seat = { state: "active", login: "hubot", githubId: HUBOT.id, githubLogin: "Hubot", version: 2 };
const REMOVED: Seat = { state: "removed", login: "hubot", version: 3 };

const asMember = (account: GitHubAccount, seat: Seat | null, presentedTokenHash: string | null, now = NOW): SignInInput => ({
  account,
  ownerLogin: "octocat",
  pinnedOwnerId: undefined,
  binding: BOUND,
  seat,
  presentedTokenHash,
  now,
});

describe("decideSignIn for a seat", () => {
  const JOIN = { kind: "join", role: "member", login: "hubot", githubId: HUBOT.id, githubLogin: "Hubot", atVersion: 1 };
  const refused = (reason: string, githubLogin = "Hubot") => ({ kind: "refuse", refusal: { reason, githubLogin } });

  test.each<[string, SignInInput, unknown]>([
    ["joins an invited login that brings its own token", asMember(HUBOT, INVITED, "hash-1"), JOIN],
    ["admits an active seat by GitHub id, with no token", asMember(HUBOT, ACTIVE, null), { kind: "allow", role: "member" }],
    ["admits an active seat whose holder renamed on GitHub", asMember({ id: HUBOT.id, login: "hubot-renamed" }, ACTIVE, null), { kind: "allow", role: "member" }],
    ["refuses an account with no seat and no token as not invited", asMember(HUBOT, null, null), refused("not_invited")],
    ["refuses a removed seat with no token as not invited", asMember(HUBOT, REMOVED, null), refused("not_invited")],
    ["refuses a token for a login that has no seat", asMember(HUBOT, null, "hash-1"), refused("invite_invalid")],
    ["refuses a revoked invite", asMember(HUBOT, REMOVED, "hash-1"), refused("invite_invalid")],
    ["refuses an invited login that brings no token", asMember(HUBOT, INVITED, null), refused("invite_invalid")],
    ["refuses a replaced token", asMember(HUBOT, INVITED, "hash-0"), refused("invite_invalid")],
    ["refuses the right token on another login", asMember({ id: "7", login: "someone" }, INVITED, "hash-1"), refused("invite_invalid", "someone")],
    ["refuses another account that took over an active seat's login", asMember({ id: "7", login: "hubot" }, ACTIVE, "hash-1"), refused("invite_invalid", "hubot")],
    ["refuses an expired invite", asMember(HUBOT, INVITED, "hash-1", EXPIRES), refused("invite_expired")],
    ["admits an active seat by GitHub id when the sign-in still carries its spent token", asMember(HUBOT, ACTIVE, "hash-1"), { kind: "allow", role: "member" }],
    ["refuses another account on an active seat's login with no token as not invited", asMember({ id: "7", login: "hubot" }, ACTIVE, null), refused("not_invited", "hubot")],
    ["joins on the seat's spelling of the login", asMember({ id: HUBOT.id, login: "HUBOT" }, INVITED, "hash-1"), { ...JOIN, githubLogin: "HUBOT" }],
  ])("%s", (_name, input, expected) => {
    expect(decideSignIn(input)).toEqual(expected as never);
  });

  test("runs the owner rule first, so a seat never admits the owner login as a member", () => {
    const owner = { ...asMember(OCTOCAT, { ...ACTIVE, login: "octocat", githubId: OCTOCAT.id }, "hash-1") };
    expect(decideSignIn(owner)).toEqual(OWNER);
    expect(decideSignIn({ ...owner, account: { id: "999", login: "octocat" } })).toMatchObject({ kind: "refuse", refusal: { reason: "owner_account_mismatch" } });
  });

  test("refuses a member too when no owner is configured", () => {
    expect(decideSignIn({ ...asMember(HUBOT, ACTIVE, null), ownerLogin: undefined })).toMatchObject({ kind: "refuse", refusal: { reason: "owner_not_configured" } });
  });
});

describe("decideSignIn", () => {
  test.each([undefined, "", "   "])("refuses everyone, an empty login too, when the owner login is %p", (ownerLogin) => {
    for (const account of [OCTOCAT, { id: "", login: "" }]) {
      for (const binding of [null, BOUND]) {
        expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account, ownerLogin, binding })).toEqual({
          kind: "refuse",
          refusal: { reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" },
        });
      }
    }
  });

  test.each(["hubot", "octocat2", "octo"])("refuses %p as not invited, bound or not", (login) => {
    for (const binding of [null, BOUND]) {
      expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: { id: "1", login }, ownerLogin: "octocat", binding })).toEqual({
        kind: "refuse",
        refusal: { reason: "not_invited", githubLogin: login },
      });
    }
  });

  test("binds the owner's id on their first sign-in", () => {
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: OCTOCAT, ownerLogin: "octocat", binding: null })).toEqual({ kind: "bind", role: "owner", binding: BOUND });
  });

  test("refuses another account under a new owner login, so changing the login alone cannot hand over the factory", () => {
    const hubot = { id: "480938", login: "hubot" };
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: hubot, ownerLogin: "hubot", binding: BOUND })).toEqual({
      kind: "refuse",
      refusal: { reason: "owner_account_mismatch", githubLogin: "hubot", githubId: "480938", setting: "FACTORY_OWNER_GITHUB_LOGIN" },
    });
  });

  test("rebinds to another account when the id pin names it", () => {
    const hubot = { id: "480938", login: "hubot" };
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: " 480938 ", account: hubot, ownerLogin: "hubot", binding: BOUND })).toEqual({
      kind: "bind",
      role: "owner",
      binding: { githubId: "480938", githubLogin: "hubot" },
    });
  });

  test("with an id pin, refuses every other account under the owner login, bound or not", () => {
    for (const binding of [null, BOUND]) {
      expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: "480938", account: OCTOCAT, ownerLogin: "octocat", binding })).toMatchObject({
        kind: "refuse",
        refusal: { reason: "owner_account_mismatch", githubId: OCTOCAT.id },
      });
    }
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: OCTOCAT.id, account: OCTOCAT, ownerLogin: "octocat", binding: BOUND })).toEqual(OWNER);
  });

  test("moves the binding when the owner renamed on GitHub and the operator followed", () => {
    const renamed = { id: OCTOCAT.id, login: "octocat-new" };
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: renamed, ownerLogin: "octocat-new", binding: BOUND })).toEqual({
      kind: "bind",
      role: "owner",
      binding: { githubId: OCTOCAT.id, githubLogin: "octocat-new" },
    });
  });

  test("allows the bound account", () => {
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: OCTOCAT, ownerLogin: "octocat", binding: BOUND })).toEqual(OWNER);
  });

  test.each([
    ["Octocat", "octocat", "octocat"],
    ["octocat", "OctoCat", "octocat"],
    ["octocat", "  octocat\n", "OCTOCAT"],
  ])("compares %p, the configured %p and the bound %p in any case", (login, ownerLogin, boundLogin) => {
    const account = { id: OCTOCAT.id, login };
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account, ownerLogin, binding: null }).kind).toBe("bind");
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account, ownerLogin, binding: { githubId: OCTOCAT.id, githubLogin: boundLogin } })).toEqual(OWNER);
  });

  test("refuses another GitHub account that now holds the bound login", () => {
    const squatter = { id: "999", login: "Octocat" };
    expect(decideSignIn({ ...NO_SEAT, pinnedOwnerId: undefined, account: squatter, ownerLogin: "octocat", binding: BOUND })).toEqual({
      kind: "refuse",
      refusal: { reason: "owner_account_mismatch", githubLogin: "Octocat", githubId: "999", setting: "FACTORY_OWNER_GITHUB_LOGIN" },
    });
  });
});

describe("describeRefusal", () => {
  test("names the account that is not invited", () => {
    expect(describeRefusal({ reason: "not_invited", githubLogin: "hubot" })).toContain("hubot");
  });

  test.each(["invite_invalid", "invite_expired"] as const)("tells %p to ask the owner for a new link", (reason) => {
    const description = describeRefusal({ reason, githubLogin: "hubot" });
    expect(description).toContain("hubot");
    expect(description).toContain("Ask the owner for a new link.");
  });

  test("names the missing setting", () => {
    expect(describeRefusal({ reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" })).toContain("FACTORY_OWNER_GITHUB_LOGIN");
  });

  test("tells the operator the account is not the bound one, which setting follows a rename, and which pin hands it over", () => {
    const description = describeRefusal({ reason: "owner_account_mismatch", githubLogin: "octocat", githubId: "999", setting: "FACTORY_OWNER_GITHUB_LOGIN" });
    expect(description).toContain("octocat (id 999) is not the account bound as owner");
    expect(description).toContain("FACTORY_OWNER_GITHUB_LOGIN");
    expect(description).toContain("FACTORY_OWNER_GITHUB_ID to 999");
  });
});
