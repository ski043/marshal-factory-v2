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

export type SeatChange = InviteChange | JoinChange | RemoveChange;
type InviteChange = { kind: "invite"; login: string; ownerLogin: string | undefined };
type JoinChange = { kind: "join"; account: GitHubAccount; tokenHash: string | null };
type RemoveChange = { kind: "remove" };

export type SeatRefusal = "is_owner" | "already_member" | "not_invited" | "invite_invalid" | "invite_expired";

type Refuse<R extends SeatRefusal> = { kind: "refuse"; reason: R };

/** What each change can decide. A caller switches over exactly the outcomes its change has. */
export type SeatDecisions = {
  invite: { kind: "invite"; atVersion: number } | Refuse<"is_owner" | "already_member">;
  join: { kind: "join"; atVersion: number; login: string } | { kind: "unchanged" } | Refuse<"invite_invalid" | "invite_expired">;
  remove: { kind: "remove"; atVersion: number; was: "invited" | "member" } | { kind: "unchanged" } | Refuse<"not_invited">;
};
export type SeatDecision = SeatDecisions[keyof SeatDecisions];

export function decideSeatChange(seat: Seat | null, change: InviteChange, now: Date): SeatDecisions["invite"];
export function decideSeatChange(seat: Seat | null, change: JoinChange, now: Date): SeatDecisions["join"];
export function decideSeatChange(seat: Seat | null, change: RemoveChange, now: Date): SeatDecisions["remove"];
export function decideSeatChange(seat: Seat | null, change: SeatChange, now: Date): SeatDecision;
export function decideSeatChange(seat: Seat | null, change: SeatChange, now: Date): SeatDecision {
  switch (change.kind) {
    case "invite":
      return decideInvite(seat, change);
    case "join":
      return decideJoin(seat, change, now);
    case "remove":
      return decideRemove(seat);
  }
}

function decideInvite(seat: Seat | null, change: InviteChange): SeatDecisions["invite"] {
  const owner = change.ownerLogin === undefined ? null : normalizeLogin(change.ownerLogin);
  if (owner === change.login) return { kind: "refuse", reason: "is_owner" };
  return seat?.state === "active" ? { kind: "refuse", reason: "already_member" } : { kind: "invite", atVersion: seat?.version ?? 0 };
}

function decideJoin(seat: Seat | null, change: JoinChange, now: Date): SeatDecisions["join"] {
  const invalid = { kind: "refuse", reason: "invite_invalid" } as const;
  if (seat?.state === "active") return seat.githubId === change.account.id ? { kind: "unchanged" } : invalid;
  if (seat?.state !== "invited") return invalid;
  if (normalizeLogin(change.account.login) !== seat.login || change.tokenHash !== seat.tokenHash) return invalid;
  return now < seat.expiresAt ? { kind: "join", atVersion: seat.version, login: seat.login } : { kind: "refuse", reason: "invite_expired" };
}

function decideRemove(seat: Seat | null): SeatDecisions["remove"] {
  if (seat === null) return { kind: "refuse", reason: "not_invited" };
  if (seat.state === "removed") return { kind: "unchanged" };
  return { kind: "remove", atVersion: seat.version, was: seat.state === "active" ? "member" : "invited" };
}
