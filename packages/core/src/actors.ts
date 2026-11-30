import { z } from "zod";

const USER = /^user:([A-Za-z0-9_-]{1,64})$/;

/** What new facts write in `by`. Stored Phase 2 facts hold a bare login, which parseActor reads as legacy, so no stored fact changes meaning. */
export const ActorId = z.string().regex(/^(user:[A-Za-z0-9_-]{1,64}|factory)$/, "expected user:<id> or factory").brand<"ActorId">();
export type ActorId = z.infer<typeof ActorId>;

export const FACTORY_ACTOR = ActorId.parse("factory");

export type ActorRef = { kind: "user"; id: string } | { kind: "factory" } | { kind: "legacy"; login: string };

/** A GitHub login has no colon, so a legacy `by` never reads as a user id. */
export function parseActor(by: string): ActorRef {
  if (by === "factory") return { kind: "factory" };
  const user = USER.exec(by);
  return user ? { kind: "user", id: user[1]! } : { kind: "legacy", login: by };
}

export const actorOf = (userId: string): ActorId => ActorId.parse(`user:${userId}`);

/** A member cannot sign in until Phase 7; the role and its table of actions are ready for it. */
export const ROLES = ["owner", "member"] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  "file",
  "answer",
  "steer",
  "interrupt",
  "stop",
  "take_over",
  "hand_back",
  "force_hand_back",
  "approve_merge",
  "retry_job",
  "retry_pr",
  "retry_revert",
  "dismiss",
  "run_command",
  "read_sandbox",
  "change_settings",
  "manage_members",
] as const;
export type Action = (typeof ACTIONS)[number];

const OWNER_ONLY: ReadonlySet<Action> = new Set(["change_settings", "manage_members", "force_hand_back"]);

/** PRD §6.7. */
export const CAN: Readonly<Record<Role, ReadonlySet<Action>>> = {
  owner: new Set(ACTIONS),
  member: new Set(ACTIONS.filter((action) => !OWNER_ONLY.has(action))),
};

export const can = (role: Role, action: Action): boolean => CAN[role].has(action);

export interface Principal {
  id: string;
  actor: ActorId;
  login: string;
  role: Role;
}

export const principalOf = (user: { id: string; githubLogin: string }, role: Role): Principal => ({ id: user.id, actor: actorOf(user.id), login: user.githubLogin, role });
