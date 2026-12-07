import { describe, expect, test } from "bun:test";
import { apiKeyHint, checkApiKey, HARNESS_IDS, HARNESSES, harnessLine, offersModel, PROVIDER_IDS } from "./harness";
import { llmModelOf } from "./llm";

describe("the harness registry", () => {
  test("lists every harness under its own id, and the providers are exactly the harnesses with a connection method", () => {
    expect(Object.keys(HARNESSES)).toEqual([...HARNESS_IDS]);
    for (const id of HARNESS_IDS) expect(HARNESSES[id].id).toBe(id);
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].methods.length > 0)).toEqual([...PROVIDER_IDS]);
  });

  test("every Claude model is one the model proxy prices", () => {
    for (const { id } of HARNESSES.claude.models) expect<string | null>(llmModelOf(id)).toBe(id);
  });

  test("a provider can reach its own hosts for each method and for its login", () => {
    for (const id of PROVIDER_IDS) {
      for (const method of HARNESSES[id].methods) expect(HARNESSES[id].egress[method].length).toBeGreaterThan(0);
      expect(HARNESSES[id].loginEgress.length).toBeGreaterThan(0);
    }
  });
});

describe("checkApiKey", () => {
  test("trims a pasted key and keeps it whole", () => {
    expect(checkApiKey("codex", "  sk-proj-abcdef123456\n")).toEqual({ kind: "ok", key: "sk-proj-abcdef123456" });
  });

  test.each([
    ["", "Paste a key first."],
    ["   ", "Paste a key first."],
    ["sk-abc def123", "A key has no spaces or line breaks."],
    ["sk-1234", "A key is at least 8 characters."],
    ["k".repeat(513), "A key is at most 512 characters."],
  ])("refuses %p", (raw, reason) => {
    expect(checkApiKey("cursor", raw)).toEqual({ kind: "refused", reason });
  });

  test("a Codex key pasted into the Grok card is refused, and Cursor takes any shape", () => {
    expect(checkApiKey("grok", "sk-proj-abcdef123456")).toEqual({ kind: "refused", reason: "A Grok Build key starts with xai-" });
    expect(checkApiKey("codex", "xai-abcdef123456")).toEqual({ kind: "refused", reason: "A Codex key starts with sk-" });
    expect(checkApiKey("cursor", "key_abcdef123456").kind).toBe("ok");
  });

  test("the hint holds the last four characters and nothing more of the key", () => {
    expect(apiKeyHint("xai-abcdefgh4f2a")).toBe("key ending 4f2a");
  });
});

describe("a job's harness and model", () => {
  test("a job offers only its harness's listed models, and null is always the default", () => {
    expect(offersModel("codex", "gpt-6.2-sol")).toBe(true);
    expect(offersModel("codex", "grok-4.6")).toBe(false);
    expect(offersModel("cursor", null)).toBe(true);
    expect(offersModel("cursor", "anything")).toBe(false);
  });

  test("the job page names the harness and the model's label, or Default", () => {
    expect(harnessLine({ harness: "codex", model: "gpt-6.2-sol" })).toBe("Codex · GPT-6.2 Sol");
    expect(harnessLine({ harness: "grok", model: null })).toBe("Grok Build · Default");
    expect(harnessLine({ harness: "claude", model: "claude-next" }), "a model the list does not know shows its id").toBe("Claude Code · claude-next");
  });
});
