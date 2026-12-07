import { z } from "zod";

const USER = /^user:([A-Za-z0-9_-]{1,64})$/;
const GITHUB = /^github:(\d{1,20})\/([A-Za-z0-9_-]{1,64})$/;

export const ActorId = z
  .string()
  .regex(/^(user:[A-Za-z0-9_-]{1,64}|github:\d{1,20}\/[A-Za-z0-9_-]{1,64}|factory)$/, "expected user:<id>, github:<id>/<login> or factory")
  .brand<"ActorId">();
export type ActorId = z.infer<typeof ActorId>;

export const FACTORY_ACTOR = ActorId.parse("factory");

/** `github`: a GitHub user with no factory account, acting on an issue. The numeric id is the identity; the login is a display snapshot. */
export type ActorRef = { kind: "user"; id: string } | { kind: "github"; id: number; login: string } | { kind: "factory" } | { kind: "legacy"; login: string };

/** A GitHub login has no colon, so a legacy `by` never reads as a user id or a GitHub actor. */
export function parseActor(by: string): ActorRef {
  if (by === "factory") return { kind: "factory" };
  const user = USER.exec(by);
  if (user) return { kind: "user", id: user[1]! };
  const github = GITHUB.exec(by);
  return github ? { kind: "github", id: Number(github[1]), login: github[2]! } : { kind: "legacy", login: by };
}

export const actorOf = (userId: string): ActorId => ActorId.parse(`user:${userId}`);

export const githubActor = (id: number, login: string): ActorId => ActorId.parse(`github:${id}/${login}`);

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

/** Who records an intent, and with which rights. A person is a Principal; the reactor's stop of a closed PR acts as the factory. */
export type Actor = Pick<Principal, "actor" | "role">;

export const AS_FACTORY: Actor = { actor: FACTORY_ACTOR, role: "owner" };

export const principalOf = (user: { id: string; githubLogin: string }, role: Role): Principal => ({ id: user.id, actor: actorOf(user.id), login: user.githubLogin, role });
