import { describe, expect, test } from "bun:test";
import { decideSignIn, describeRefusal } from "./sign-in";

describe("decideSignIn", () => {
  test("allows the owner as owner", () => {
    expect(decideSignIn({ githubLogin: "octocat", ownerLogin: "octocat" })).toEqual({ kind: "allow", role: "owner" });
  });

  test.each([
    ["Octocat", "octocat"],
    ["octocat", "OctoCat"],
    ["octocat", "  octocat\n"],
  ])("allows %p when the owner is configured as %p", (githubLogin, ownerLogin) => {
    expect(decideSignIn({ githubLogin, ownerLogin })).toEqual({ kind: "allow", role: "owner" });
  });

  test.each(["hubot", "octocat2", "octo"])("refuses %p as not invited", (githubLogin) => {
    expect(decideSignIn({ githubLogin, ownerLogin: "octocat" })).toEqual({ kind: "refuse", refusal: { reason: "not_invited", githubLogin } });
  });

  test.each([undefined, "", "   "])("refuses everyone, an empty login too, when the owner login is %p", (ownerLogin) => {
    for (const githubLogin of ["octocat", ""]) {
      const decision = decideSignIn({ githubLogin, ownerLogin });
      expect(decision).toEqual({ kind: "refuse", refusal: { reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" } });
    }
  });
});

describe("describeRefusal", () => {
  test("names the account that is not invited", () => {
    expect(describeRefusal({ reason: "not_invited", githubLogin: "hubot" })).toContain("hubot");
  });

  test("names the missing setting", () => {
    expect(describeRefusal({ reason: "owner_not_configured", setting: "FACTORY_OWNER_GITHUB_LOGIN" })).toContain("FACTORY_OWNER_GITHUB_LOGIN");
  });
});
