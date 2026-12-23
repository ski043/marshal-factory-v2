import { describe, expect, test } from "bun:test";
import { RepoFullName } from "./ids";
import { type Overrides, parseOverrides, routeRepo } from "./overrides";

describe("parseOverrides", () => {
  test.each<[string, string[], Overrides]>([
    ["no override labels", ["bug", "factory", "type:feature"], { kind: "ok", harness: null, repo: null }],
    ["an agent label leaves the model to the lower layers", ["agent:codex"], { kind: "ok", harness: { harness: "codex" }, repo: null }],
    ["keys and values are trimmed and case-insensitive", [" Agent : Codex ", "MODEL:GPT-6.2-Sol"], { kind: "ok", harness: { harness: "codex", model: "gpt-6.2-sol" }, repo: null }],
    ["a model alone picks the one harness that offers it", ["model:grok-4.6"], { kind: "ok", harness: { harness: "grok", model: "grok-4.6" }, repo: null }],
    ["a repo label keeps the name as written", ["repo:Acme/API"], { kind: "ok", harness: null, repo: "Acme/API" }],
    ["the same value twice is one label", ["agent:codex", "agent:CODEX"], { kind: "ok", harness: { harness: "codex" }, repo: null }],
    ["an unknown harness names the valid ones", ["agent:gemini"], { kind: "refused", note: "agent:gemini is not a harness. Use one of claude, codex, cursor, grok, opencode." }],
    ["an unknown model", ["model:gpt-9"], { kind: "refused", note: "model:gpt-9 is not a model any harness offers." }],
    ["an agent and a model that disagree", ["agent:claude", "model:gpt-6.2-sol"], { kind: "refused", note: "Claude Code does not offer model:gpt-6.2-sol." }],
    ["two values for one key", ["agent:codex", "agent:claude"], { kind: "refused", note: "Conflicting labels: agent:codex, agent:claude. Keep one." }],
    ["two repos", ["repo:web", "repo:api"], { kind: "refused", note: "Conflicting labels: repo:web, repo:api. Keep one." }],
    ["a key with no value", ["repo:"], { kind: "refused", note: "The label repo: names no repo." }],
  ])("%s", (_, labels, expected) => {
    expect(parseOverrides(labels)).toEqual(expected);
  });
});

describe("routeRepo", () => {
  const registered = ["acme/web", "acme/api", "beta/api"].map((name) => RepoFullName.parse(name));
  test.each<[string, string | null]>([
    ["acme/web", "acme/web"],
    ["ACME/Web", "acme/web"],
    ["web", "acme/web"],
    ["Web", "acme/web"],
    ["api", null],
    ["beta/api", "beta/api"],
    ["acme/unknown", null],
    ["unknown", null],
    ["other/web", null],
  ])("%s routes to %s", (name, expected) => {
    expect(routeRepo(name, registered)).toBe(expected as RepoFullName | null);
  });
});
