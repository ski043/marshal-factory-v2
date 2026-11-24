import { describe, expect, test } from "bun:test";
import { decideSignIn, describeRefusal, type GitHubAccount, type OwnerBinding } from "./sign-in";

const OCTOCAT: GitHubAccount = { id: "583231", login: "octocat" };
const BOUND: OwnerBinding = { githubId: "583231", githubLogin: "octocat" };
const OWNER = { kind: "allow", role: "owner" } as const;

describe("decideSignIn", () => {
  test.each([undefined, "", "   "])("refuses everyone, an empty login too, when the owner login is %p", (ownerLogin) => {
    for (const account of [OCTOCAT, { id: "", login: "" }]) {
      for (const binding of [null, BOUND]) {
        expect(decideSignIn({ account, ownerLogin, binding })).toEqual({
          kind: "refuse",
          refusal: { reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" },
        });
      }
    }
  });

  test.each(["hubot", "octocat2", "octo"])("refuses %p as not invited, bound or not", (login) => {
    for (const binding of [null, BOUND]) {
      expect(decideSignIn({ account: { id: "1", login }, ownerLogin: "octocat", binding })).toEqual({
        kind: "refuse",
        refusal: { reason: "not_invited", githubLogin: login },
      });
    }
  });

  test("binds the owner's id on their first sign-in", () => {
    expect(decideSignIn({ account: OCTOCAT, ownerLogin: "octocat", binding: null })).toEqual({ kind: "bind", role: "owner", binding: BOUND });
  });

  test("binds the new owner's id when the operator changes the owner login", () => {
    const hubot = { id: "480938", login: "hubot" };
    expect(decideSignIn({ account: hubot, ownerLogin: "hubot", binding: BOUND })).toEqual({
      kind: "bind",
      role: "owner",
      binding: { githubId: "480938", githubLogin: "hubot" },
    });
  });

  test("moves the binding when the owner renamed on GitHub and the operator followed", () => {
    const renamed = { id: OCTOCAT.id, login: "octocat-new" };
    expect(decideSignIn({ account: renamed, ownerLogin: "octocat-new", binding: BOUND })).toEqual({
      kind: "bind",
      role: "owner",
      binding: { githubId: OCTOCAT.id, githubLogin: "octocat-new" },
    });
  });

  test("allows the bound account", () => {
    expect(decideSignIn({ account: OCTOCAT, ownerLogin: "octocat", binding: BOUND })).toEqual(OWNER);
  });

  test.each([
    ["Octocat", "octocat", "octocat"],
    ["octocat", "OctoCat", "octocat"],
    ["octocat", "  octocat\n", "OCTOCAT"],
  ])("compares %p, the configured %p and the bound %p in any case", (login, ownerLogin, boundLogin) => {
    const account = { id: OCTOCAT.id, login };
    expect(decideSignIn({ account, ownerLogin, binding: null }).kind).toBe("bind");
    expect(decideSignIn({ account, ownerLogin, binding: { githubId: OCTOCAT.id, githubLogin: boundLogin } })).toEqual(OWNER);
  });

  test("refuses another GitHub account that now holds the bound login", () => {
    const squatter = { id: "999", login: "Octocat" };
    expect(decideSignIn({ account: squatter, ownerLogin: "octocat", binding: BOUND })).toEqual({
      kind: "refuse",
      refusal: { reason: "owner_account_mismatch", githubLogin: "Octocat", setting: "FACTORY_OWNER_GITHUB_LOGIN" },
    });
  });
});

describe("describeRefusal", () => {
  test("names the account that is not invited", () => {
    expect(describeRefusal({ reason: "not_invited", githubLogin: "hubot" })).toContain("hubot");
  });

  test("names the missing setting", () => {
    expect(describeRefusal({ reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" })).toContain("FACTORY_OWNER_GITHUB_LOGIN");
  });

  test("tells the operator the login changed hands, and which setting follows a rename", () => {
    const description = describeRefusal({ reason: "owner_account_mismatch", githubLogin: "octocat", setting: "FACTORY_OWNER_GITHUB_LOGIN" });
    expect(description).toContain("octocat now belongs to a different GitHub account");
    expect(description).toContain("FACTORY_OWNER_GITHUB_LOGIN");
  });
});
