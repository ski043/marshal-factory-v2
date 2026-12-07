import type { GitHubAccount } from "./sign-in";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

/** A GitHub login in the one spelling seats are keyed by, or null when GitHub would not accept it. */
export function normalizeLogin(login: string): string | null {
  const lowered = login.trim().replace(/^@/, "").toLowerCase();
  return GITHUB_LOGIN.test(lowered) ? lowered : null;
}

export const SEAT_STATES = ["invited", "active", "removed"] as const;
export type SeatState = (typeof SEAT_STATES)[number];

/** One invited login. `version` is its stream's version, which every change to the seat is appended against. */
export type Seat =
  | { state: "invited"; login: string; tokenHash: string; expiresAt: Date; version: number }
  | { state: "active"; login: string; githubId: string; githubLogin: string; version: number }
  | { state: "removed"; login: string; version: number };

export type SeatChange =
  | { kind: "invite"; login: string; ownerLogin: string | undefined }
  | { kind: "join"; account: GitHubAccount; tokenHash: string | null }
  | { kind: "remove" };

export type SeatRefusal = "is_owner" | "already_member" | "not_invited" | "invite_invalid" | "invite_expired";

export type SeatDecision =
  | { kind: "invite"; atVersion: number }
  | { kind: "join"; atVersion: number }
  | { kind: "remove"; atVersion: number; was: "invited" | "member" }
  | { kind: "unchanged" }
  | { kind: "refuse"; reason: SeatRefusal };

const refuse = (reason: SeatRefusal): SeatDecision => ({ kind: "refuse", reason });

export function decideSeatChange(seat: Seat | null, change: SeatChange, now: Date): SeatDecision {
  const atVersion = seat?.version ?? 0;
  switch (change.kind) {
    case "invite": {
      const owner = change.ownerLogin === undefined ? null : normalizeLogin(change.ownerLogin);
      if (owner === change.login) return refuse("is_owner");
      return seat?.state === "active" ? refuse("already_member") : { kind: "invite", atVersion };
    }
    case "join": {
      if (seat?.state === "active") return seat.githubId === change.account.id ? { kind: "unchanged" } : refuse("invite_invalid");
      if (seat?.state !== "invited") return refuse("invite_invalid");
      if (normalizeLogin(change.account.login) !== seat.login || change.tokenHash !== seat.tokenHash) return refuse("invite_invalid");
      return now < seat.expiresAt ? { kind: "join", atVersion } : refuse("invite_expired");
    }
    case "remove": {
      if (seat === null) return refuse("not_invited");
      if (seat.state === "removed") return { kind: "unchanged" };
      return { kind: "remove", atVersion, was: seat.state === "active" ? "member" : "invited" };
    }
  }
}
