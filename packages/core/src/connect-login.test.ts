import { describe, expect, test } from "bun:test";
import { isLiveLogin, LOGIN_SPECS, LOGIN_TIMINGS, type Login, loginPrompt, loginStateAt, scrubLine, stepLogin } from "./connect-login";
import type { LoginProviderId } from "./harness";

const E = "\x1b";

const CODEX_STDOUT = [
  `Welcome to Codex [v${E}[90m0.172.0${E}[0m]`,
  `${E}[90mOpenAI's command-line coding agent${E}[0m`,
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "1. Open this link in your browser and sign in to your account",
  `   ${E}[94mhttps://auth.openai.com/codex/device${E}[0m`,
  `2. Enter this one-time code ${E}[90m(expires in 15 minutes)${E}[0m`,
  `   ${E}[94mBRQI-SC2DB${E}[0m`,
  `${E}[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.${E}[0m`,
  "",
].join("\n");

const CURSOR_URL = "https://cursor.com/loginDeepControl?challenge=Q2hhbGxlbmdlLWZvci10aGUtc3Bpa2UtZml4dHVyZTAx&uuid=3f6c1e2a-9b4d-4e8f-a1c2-7d5e9f0b3a64&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true";
const CURSOR_STDOUT = ["Starting login process...", "Authenticating with Cursor...", "Waiting for browser authentication...", `Open a browser and navigate to this link: ${CURSOR_URL}`, ""].join("\n");

const GROK_OUTPUT = [
  "To sign in, open this URL in your browser:",
  "  https://accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD",
  "  (Could not open browser automatically — open the URL above manually.)",
  "Confirm this code in your browser:",
  "  KQ7M-W2PD",
  `${E}[90mOnly continue with a code you requested. Don't share it with anyone.${E}[0m`,
  "Waiting for authorization...",
  "",
].join("\n");

const t0 = new Date("2026-11-30T17:00:00Z");
const after = (ms: number) => new Date(t0.getTime() + ms);
const starting: Login = { state: "starting", startedAt: t0 };

const waitingFor = (provider: LoginProviderId, text: string) => stepLogin(provider, starting, { kind: "output", text, at: t0 });

describe("connect-login", () => {
  test("each provider's recorded stdout yields its URL and code", () => {
    expect(loginPrompt("codex", CODEX_STDOUT)).toEqual({ url: "https://auth.openai.com/codex/device", userCode: "BRQI-SC2DB" });
    expect(loginPrompt("cursor", CURSOR_STDOUT)).toEqual({ url: CURSOR_URL, userCode: null });
    expect(loginPrompt("grok", GROK_OUTPUT)).toEqual({ url: "https://accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD", userCode: "KQ7M-W2PD" });
  });

  test("each prompt arms the provider's countdown", () => {
    expect(waitingFor("codex", CODEX_STDOUT)).toEqual({ state: "waiting", url: "https://auth.openai.com/codex/device", userCode: "BRQI-SC2DB", expiresAt: after(15 * 60_000) });
    expect(waitingFor("cursor", CURSOR_STDOUT)).toMatchObject({ state: "waiting", expiresAt: after(24 * 60_000) });
    expect(waitingFor("grok", GROK_OUTPUT)).toMatchObject({ state: "waiting", expiresAt: after(25 * 60_000) });
  });

  test("a link off the provider's sign-in host yields no prompt", () => {
    const hostile: Record<LoginProviderId, (url: string) => string> = {
      codex: (url) => CODEX_STDOUT.replace("https://auth.openai.com/codex/device", url),
      cursor: (url) => CURSOR_STDOUT.replace(CURSOR_URL, url),
      grok: (url) => GROK_OUTPUT.replace("https://accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD", url),
    };
    const links: Record<LoginProviderId, string[]> = {
      codex: ["javascript:alert(1)//auth.openai.com/codex/device", "https://evil.example/codex/device", "https://auth.openai.com.evil.com/codex/device"],
      cursor: ["javascript:alert(1)//cursor.com/loginDeepControl?challenge=x", "https://evil.example/loginDeepControl?challenge=x", "https://cursor.com.evil.com/loginDeepControl?challenge=x"],
      grok: ["javascript:alert(1)//accounts.x.ai/oauth2/device?user_code=KQ7M-W2PD", "https://evil.example/oauth2/device?user_code=KQ7M-W2PD", "https://accounts.x.ai.evil.com/oauth2/device?user_code=KQ7M-W2PD"],
    };
    for (const provider of ["codex", "cursor", "grok"] as const) {
      for (const link of links[provider]) expect(loginPrompt(provider, hostile[provider](link)), `${provider}: ${link}`).toBeNull();
    }
  });

  test("a line without a match stays starting", () => {
    const codexUrlOnly = CODEX_STDOUT.slice(0, CODEX_STDOUT.indexOf("2. Enter"));
    expect(waitingFor("codex", codexUrlOnly), "the URL arrived but not the code yet").toBe(starting);
    expect(waitingFor("cursor", "Starting login process...\nAuthenticating with Cursor...\n")).toBe(starting);
    expect(waitingFor("grok", "To sign in, open this URL in your browser:\n")).toBe(starting);
    expect(waitingFor("grok", CODEX_STDOUT), "another provider's prompt").toBe(starting);
  });

  test("exit 0 after waiting is approved, a deadline is expired", () => {
    const waiting = waitingFor("codex", CODEX_STDOUT);
    expect(stepLogin("codex", waiting, { kind: "exit", code: 0, loginFile: '{"tokens":{}}', lastLine: "Successfully logged in", at: after(60_000) })).toEqual({ state: "approved" });
    expect(stepLogin("codex", waiting, { kind: "exit", code: 0, loginFile: null, lastLine: "", at: after(60_000) })).toMatchObject({ state: "failed" });

    const lapse = after(LOGIN_SPECS.codex.linkLifetimeMs + LOGIN_TIMINGS.exitGraceMs);
    expect(stepLogin("codex", waiting, { kind: "tick", at: new Date(lapse.getTime() - 1) }), "inside the grace").toBe(waiting);
    expect(stepLogin("codex", waiting, { kind: "tick", at: lapse })).toMatchObject({ state: "expired" });
    expect(stepLogin("codex", waiting, { kind: "exit", code: 1, loginFile: null, lastLine: "Error logging in: device auth timed out after 15 minutes", at: after(900_700) })).toEqual({
      state: "expired",
      error: "Error logging in: device auth timed out after 15 minutes",
    });
  });

  test("an early non-zero exit fails with the scrubbed last line", () => {
    const waiting = waitingFor("cursor", CURSOR_STDOUT);
    expect(stepLogin("cursor", waiting, { kind: "exit", code: 1, loginFile: null, lastLine: `${E}[31mLogin failed or timed out. Please try again.${E}[0m`, at: after(2_000) })).toEqual({
      state: "failed",
      error: "Login failed or timed out. Please try again.",
    });
    expect(stepLogin("codex", starting, { kind: "exit", code: 1, loginFile: null, lastLine: "Error: bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.x refused", at: after(5_100) })).toEqual({
      state: "failed",
      error: "Error: bearer [redacted] refused",
    });
  });

  test("a login that prints no link fails once the prompt window passes", () => {
    expect(stepLogin("grok", starting, { kind: "tick", at: after(LOGIN_TIMINGS.promptWithinMs - 1) })).toBe(starting);
    expect(stepLogin("grok", starting, { kind: "tick", at: after(LOGIN_TIMINGS.promptWithinMs) })).toMatchObject({ state: "failed" });
  });

  test("cancel and a crash end an open login, and an ended login takes no further event", () => {
    const waiting = waitingFor("grok", GROK_OUTPUT);
    expect(stepLogin("grok", waiting, { kind: "cancelled" })).toEqual({ state: "cancelled" });
    expect(stepLogin("grok", starting, { kind: "crashed", error: "sandbox create failed" })).toEqual({ state: "failed", error: "sandbox create failed" });
    const cancelled: Login = { state: "cancelled" };
    expect(stepLogin("grok", cancelled, { kind: "exit", code: 0, loginFile: "{}", lastLine: "", at: after(1) })).toBe(cancelled);
  });

  test("a waiting row past its link's deadline reads as expired, so the card stops polling it", () => {
    const row = { state: "waiting" as const, createdAt: t0, expiresAt: after(15 * 60_000) };
    const deadline = 15 * 60_000 + LOGIN_TIMINGS.exitGraceMs;
    expect(isLiveLogin(row, after(deadline - 1))).toBe(true);
    expect(isLiveLogin(row, after(deadline))).toBe(false);
    expect(loginStateAt(row, after(deadline))).toBe("expired");
  });

  test("a starting row whose task died reads as failed after the start window, not after the 40-minute sweep", () => {
    const row = { state: "starting" as const, createdAt: t0, expiresAt: null };
    expect(loginStateAt(row, after(LOGIN_TIMINGS.startingMs - 1))).toBe("starting");
    expect(loginStateAt(row, after(LOGIN_TIMINGS.startingMs))).toBe("failed");
    expect(isLiveLogin(row, after(LOGIN_TIMINGS.startingMs))).toBe(false);
  });

  test("scrubLine keeps one short line", () => {
    expect(scrubLine(`  a\n  b ${"x".repeat(400)}`)).toBe("a b [redacted]");
    expect(scrubLine("y ".repeat(400)).length).toBe(300);
  });
});
