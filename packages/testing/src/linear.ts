import { createHmac, randomUUID } from "node:crypto";

export interface FakeLinearUser {
  id: string;
  name: string;
  active: boolean;
  guest: boolean;
  app: boolean;
}

export interface FakeLinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

export interface FakeLinearLabel {
  id: string;
  name: string;
  isGroup: boolean;
  parentId: string | null;
  teamId: string | null;
  archivedAt: string | null;
}

export interface FakeLinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  teamId: string;
  stateId: string;
  labelIds: string[];
  archivedAt: string | null;
  deleted: boolean;
  history: { createdAt: string; addedLabelIds: string[]; actorId: string | null }[];
}

export interface FakeLinearComment {
  id: string;
  issueId: string;
  body: string;
  userId: string | null;
  bot: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface FakeLinearWebhook {
  id: string;
  url: string;
  secret: string | null;
  label: string;
  allPublicTeams: boolean;
  resourceTypes: string[];
  enabled: boolean;
}

export interface FakeLinearCall {
  operation: string;
  variables: Record<string, unknown>;
}

type Reply = { status: number; body: unknown };

const DEFAULT_STATES: readonly [string, string][] = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["In Review", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
];

const errorReply = (message: string, code?: string, status = 200): Reply => ({ status, body: { errors: [{ message, extensions: code ? { code } : {} }] } });

/** Linear's message for a create under an id that exists is not documented, so the fake answers with one no code may match on. */
const TAKEN = "Something went wrong";

function paged<T extends { id: string }>(rows: readonly T[], first: number, after: unknown) {
  const start = after ? rows.findIndex((r) => r.id === after) + 1 : 0;
  const page = rows.slice(start, start + first);
  return { page, pageInfo: { hasNextPage: start + first < rows.length, endCursor: page.at(-1)?.id ?? null } };
}

export class FakeLinear {
  readonly organization = { id: randomUUID(), name: "Acme", urlKey: "acme" };
  readonly users = new Map<string, FakeLinearUser>();
  readonly teams = new Map<string, { id: string; key: string; states: FakeLinearState[] }>();
  readonly labels = new Map<string, FakeLinearLabel>();
  readonly issues = new Map<string, FakeLinearIssue>();
  readonly comments = new Map<string, FakeLinearComment>();
  readonly webhooks = new Map<string, FakeLinearWebhook>();
  readonly calls: FakeLinearCall[] = [];
  readonly scripted = new Map<string, Reply[]>();
  readonly viewer: FakeLinearUser;
  readonly team: { id: string; key: string; states: FakeLinearState[] };
  now: () => Date = () => new Date();
  private issueCount = 0;

  constructor(readonly apiKey = `lin_api_${randomUUID().replaceAll("-", "")}`) {
    this.viewer = this.addUser("Owner Olivia");
    this.team = this.addTeam("ENG");
  }

  addUser(name: string, over: Partial<Omit<FakeLinearUser, "name">> = {}): FakeLinearUser {
    const user = { id: randomUUID(), name, active: true, guest: false, app: false, ...over };
    this.users.set(user.id, user);
    return user;
  }

  addTeam(key: string, states: readonly [string, string][] = DEFAULT_STATES) {
    const team = { id: randomUUID(), key, states: states.map(([name, type], position) => ({ id: randomUUID(), name, type, position })) };
    this.teams.set(team.id, team);
    return team;
  }

  stateNamed(name: string, teamId = this.team.id): FakeLinearState {
    const state = this.teams.get(teamId)?.states.find((s) => s.name === name);
    if (!state) throw new Error(`team ${teamId} has no state ${name}`);
    return state;
  }

  labelNamed(name: string, group: string | null = null): FakeLinearLabel {
    const parentId = group ? this.labelNamed(group, null).id : null;
    if (group) this.labels.get(parentId!)!.isGroup = true;
    const found = [...this.labels.values()].find((l) => l.name.toLowerCase() === name.toLowerCase() && l.parentId === parentId);
    if (found) return found;
    const label = { id: randomUUID(), name, isGroup: false, parentId, teamId: null, archivedAt: null };
    this.labels.set(label.id, label);
    return label;
  }

  seedIssue(over: { title?: string; description?: string; state?: string; labels?: string[]; repo?: string; teamId?: string } = {}): FakeLinearIssue {
    const teamId = over.teamId ?? this.team.id;
    const team = this.teams.get(teamId)!;
    const issue: FakeLinearIssue = {
      id: randomUUID(),
      identifier: `${team.key}-${++this.issueCount}`,
      title: over.title ?? `Issue ${this.issueCount}`,
      description: over.description ?? "",
      teamId,
      stateId: this.stateNamed(over.state ?? "Todo", teamId).id,
      labelIds: [...(over.labels ?? []).map((n) => this.labelNamed(n).id), ...(over.repo ? [this.labelNamed(over.repo, "Repository").id] : [])],
      archivedAt: null,
      deleted: false,
      history: [],
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  label(issueId: string, name: string, by: FakeLinearUser | null, at = this.now()): { updatedFrom: Record<string, unknown> } {
    const issue = this.issue(issueId);
    const label = this.labelNamed(name);
    const before = [...issue.labelIds];
    if (!issue.labelIds.includes(label.id)) issue.labelIds.push(label.id);
    issue.history.push({ createdAt: at.toISOString(), addedLabelIds: [label.id], actorId: by?.id ?? null });
    return { updatedFrom: { labelIds: before } };
  }

  unlabel(issueId: string, name: string, by: FakeLinearUser | null, at = this.now()): { updatedFrom: Record<string, unknown> } {
    const issue = this.issue(issueId);
    const label = this.labelNamed(name);
    const before = [...issue.labelIds];
    issue.labelIds = issue.labelIds.filter((id) => id !== label.id);
    issue.history.push({ createdAt: at.toISOString(), addedLabelIds: [], actorId: by?.id ?? null });
    return { updatedFrom: { labelIds: before } };
  }

  move(issueId: string, stateName: string, by: FakeLinearUser | null, at = this.now()): { updatedFrom: Record<string, unknown> } {
    const issue = this.issue(issueId);
    const from = issue.stateId;
    issue.stateId = this.stateNamed(stateName, issue.teamId).id;
    issue.history.push({ createdAt: at.toISOString(), addedLabelIds: [], actorId: by?.id ?? null });
    return { updatedFrom: { stateId: from } };
  }

  commentAs(issueId: string, by: FakeLinearUser, body: string, at = this.now()): FakeLinearComment {
    const comment = { id: randomUUID(), issueId, body, userId: by.id, bot: by.app, createdAt: at.toISOString(), updatedAt: at.toISOString(), archivedAt: null };
    this.comments.set(comment.id, comment);
    return comment;
  }

  commentsOn(issueId: string): FakeLinearComment[] {
    return [...this.comments.values()].filter((c) => c.issueId === issueId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  issue(id: string): FakeLinearIssue {
    const issue = this.issues.get(id);
    if (!issue) throw new Error(`no fake Linear issue ${id}`);
    return issue;
  }

  stateOf(issueId: string): FakeLinearState {
    const issue = this.issue(issueId);
    return this.teams.get(issue.teamId)!.states.find((s) => s.id === issue.stateId)!;
  }

  labelNamesOf(issueId: string): string[] {
    return this.issue(issueId).labelIds.map((id) => this.labels.get(id)!.name);
  }

  issueData(issueId: string): Record<string, unknown> {
    const issue = this.issue(issueId);
    const state = this.stateOf(issueId);
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      stateId: state.id,
      state: { id: state.id, name: state.name, type: state.type },
      teamId: issue.teamId,
      archivedAt: issue.archivedAt,
      labelIds: [...issue.labelIds],
      labels: issue.labelIds.map((id) => ({ id, name: this.labels.get(id)!.name, parentId: this.labels.get(id)!.parentId })),
    };
  }

  issueDelivery(issueId: string, action: "create" | "update" | "remove", by: FakeLinearUser | null, updatedFrom?: Record<string, unknown>): Record<string, unknown> {
    return this.payload("Issue", action, this.issueData(issueId), by, updatedFrom);
  }

  commentDelivery(comment: FakeLinearComment): Record<string, unknown> {
    const by = comment.userId ? (this.users.get(comment.userId) ?? null) : null;
    return this.payload("Comment", "create", { id: comment.id, body: comment.body, issueId: comment.issueId, userId: comment.userId, createdAt: comment.createdAt, ...(comment.bot ? { botActor: { id: "app" } } : {}) }, by);
  }

  private payload(type: string, action: string, data: Record<string, unknown>, by: FakeLinearUser | null, updatedFrom?: Record<string, unknown>): Record<string, unknown> {
    const actor = by ? { id: by.id, type: by.app ? "OauthClient" : "user", name: by.name } : { id: "integration", type: "integration", name: "Integration" };
    return { action, type, organizationId: this.organization.id, webhookTimestamp: this.now().getTime(), actor, data, ...(updatedFrom ? { updatedFrom } : {}), createdAt: this.now().toISOString() };
  }

  sign(payload: Record<string, unknown>, delivery: string = randomUUID(), secret?: string): { headers: Headers; body: Uint8Array<ArrayBuffer> } {
    const key = secret ?? [...this.webhooks.values()][0]?.secret;
    if (!key) throw new Error("no webhook secret to sign with: register a webhook or pass one");
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const headers = new Headers({
      "content-type": "application/json",
      "linear-delivery": delivery,
      "linear-event": String(payload.type),
      "linear-signature": createHmac("sha256", key).update(body).digest("hex"),
    });
    return { headers, body };
  }

  writes(): FakeLinearCall[] {
    return this.calls.filter((c) => /Create|Update/.test(c.operation));
  }

  writesTo(id: string): FakeLinearCall[] {
    return this.writes().filter((c) => c.variables.id === id || (c.variables.input as { id?: unknown } | undefined)?.id === id);
  }

  readonly fetch = async (_input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const { operationName, variables = {} } = JSON.parse(String(init.body)) as { operationName: string; variables?: Record<string, unknown> };
    this.calls.push({ operation: operationName, variables });
    const reply = new Headers(init.headers).get("authorization") !== this.apiKey ? errorReply("Authentication required, not authenticated", "AUTHENTICATION_ERROR", 401) : (this.scripted.get(operationName)?.shift() ?? this.answer(operationName, variables));
    return Response.json(reply.body, { status: reply.status });
  };

  private answer(operation: string, v: Record<string, unknown>): Reply {
    const ok = (data: unknown): Reply => ({ status: 200, body: { data } });
    switch (operation) {
      case "Viewer":
        return ok({ viewer: { id: this.viewer.id, name: this.viewer.name, organization: this.organization } });
      case "Webhooks":
        return ok({ webhooks: { nodes: [...this.webhooks.values()].map((w) => ({ id: w.id, url: w.url })) } });
      case "WebhookCreate": {
        const input = v.input as Omit<FakeLinearWebhook, "id" | "enabled">;
        const hook = { id: randomUUID(), enabled: true, ...input };
        this.webhooks.set(hook.id, hook);
        return ok({ webhookCreate: { success: true, webhook: { id: hook.id } } });
      }
      case "WebhookUpdate": {
        const hook = this.webhooks.get(String(v.id));
        if (!hook) return errorReply("Entity not found: Webhook");
        Object.assign(hook, v.input);
        return ok({ webhookUpdate: { success: true } });
      }
      case "LabelsNamed": {
        const name = String(v.name).toLowerCase();
        const named = [...this.labels.values()].filter((l) => !l.teamId && l.name.toLowerCase() === name);
        return ok({ issueLabels: { nodes: named.map((l) => ({ id: l.id, name: l.name, isGroup: l.isGroup, archivedAt: l.archivedAt, parent: l.parentId ? { id: l.parentId } : null })) } });
      }
      case "Label": {
        const label = this.labels.get(String(v.id));
        return label ? ok({ issueLabel: { id: label.id } }) : errorReply("Entity not found: IssueLabel");
      }
      case "IssueLabelCreate": {
        const input = v.input as { id: string; name: string; isGroup?: boolean; parentId?: string };
        if (this.labels.has(input.id)) return errorReply(TAKEN);
        if ([...this.labels.values()].some((l) => !l.teamId && l.name.toLowerCase() === input.name.toLowerCase() && l.parentId === (input.parentId ?? null))) return errorReply("Duplicate label name", "INVALID_INPUT");
        this.labels.set(input.id, { id: input.id, name: input.name, isGroup: input.isGroup ?? false, parentId: input.parentId ?? null, teamId: null, archivedAt: null });
        return ok({ issueLabelCreate: { success: true } });
      }
      case "Issue": {
        const issue = this.issues.get(String(v.id));
        return issue && !issue.deleted ? ok({ issue: this.issueNode(issue) }) : errorReply("Entity not found: Issue");
      }
      case "IssuesById": {
        const ids = new Set(v.ids as string[]);
        return ok({ issues: { nodes: [...this.issues.values()].filter((i) => ids.has(i.id) && !i.deleted).map((i) => this.issueNode(i)) } });
      }
      case "ReadyIssues": {
        const [label, failed] = [String(v.label).toLowerCase(), String(v.failed).toLowerCase()];
        const names = (i: FakeLinearIssue) => this.labelNamesOf(i.id).map((n) => n.toLowerCase());
        const ready = [...this.issues.values()].filter((i) => !i.deleted && !i.archivedAt && this.stateOf(i.id).type === "unstarted" && names(i).includes(label) && !names(i).includes(failed));
        const { page, pageInfo } = paged(ready, 50, v.after);
        return ok({ issues: { nodes: page.map((i) => this.issueNode(i)), pageInfo } });
      }
      case "CommentsSince": {
        const issue = this.issues.get(String(v.id));
        if (!issue || issue.deleted) return errorReply("Entity not found: Issue");
        const since = Date.parse(String(v.since));
        const newestFirst = this.commentsOn(issue.id)
          .filter((c) => Date.parse(c.createdAt) > since)
          .reverse();
        const { page, pageInfo } = paged(newestFirst, 100, v.after);
        const nodes = page.map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, user: c.userId ? { id: c.userId, name: this.users.get(c.userId)?.name ?? "" } : null, botActor: c.bot ? { id: "app" } : null }));
        return ok({ issue: { comments: { nodes, pageInfo } } });
      }
      case "Labeling": {
        const issue = this.issues.get(String(v.id));
        if (!issue || issue.deleted) return errorReply("Entity not found: Issue");
        const watch = new Set(v.watch as string[]);
        const history = issue.history.map((h) => {
          const actor = h.actorId ? this.users.get(h.actorId) : undefined;
          return { createdAt: h.createdAt, addedLabelIds: h.addedLabelIds, actor: actor && !actor.app ? { id: actor.id, name: actor.name } : null, botActor: actor?.app ? { id: "app" } : null };
        });
        const comments = this.commentsOn(issue.id).filter((c) => watch.has(c.id)).map((c) => ({ id: c.id, updatedAt: c.updatedAt }));
        return ok({ issue: { history: { nodes: history.slice(0, 100), pageInfo: { hasNextPage: history.length > 100 } }, comments: { nodes: comments } } });
      }
      case "User": {
        const user = this.users.get(String(v.id));
        return user ? ok({ user }) : errorReply("Entity not found: User");
      }
      case "TeamStates": {
        const team = this.teams.get(String(v.id));
        return team ? ok({ team: { states: { nodes: team.states } } }) : errorReply("Entity not found: Team");
      }
      case "IssueUpdate": {
        const issue = this.issues.get(String(v.id));
        if (!issue || issue.deleted) return errorReply("Entity not found: Issue");
        const input = v.input as { stateId?: string; addedLabelIds?: string[]; removedLabelIds?: string[] };
        const at = this.now().toISOString();
        if (input.stateId) issue.stateId = input.stateId;
        const added = (input.addedLabelIds ?? []).filter((id) => !issue.labelIds.includes(id));
        issue.labelIds = [...issue.labelIds.filter((id) => !input.removedLabelIds?.includes(id)), ...added];
        issue.history.push({ createdAt: at, addedLabelIds: added, actorId: this.viewer.id });
        return ok({ issueUpdate: { success: true } });
      }
      case "CommentCreate": {
        const input = v.input as { id: string; issueId: string; body: string };
        if (this.comments.has(input.id)) return errorReply(TAKEN);
        if (!this.issues.has(input.issueId) || this.issues.get(input.issueId)!.deleted) return errorReply("Entity not found: Issue");
        const at = this.now().toISOString();
        this.comments.set(input.id, { id: input.id, issueId: input.issueId, body: input.body, userId: this.viewer.id, bot: false, createdAt: at, updatedAt: at, archivedAt: null });
        return ok({ commentCreate: { success: true } });
      }
      case "Comment": {
        const comment = this.comments.get(String(v.id));
        return comment ? ok({ comment: { id: comment.id, archivedAt: comment.archivedAt } }) : errorReply("Entity not found: Comment");
      }
      case "CommentUpdate": {
        const comment = this.comments.get(String(v.id));
        if (!comment) return errorReply("Entity not found: Comment");
        comment.body = (v.input as { body: string }).body;
        comment.updatedAt = this.now().toISOString();
        return ok({ commentUpdate: { success: true } });
      }
      default:
        return errorReply(`the fake Linear does not serve ${operation}`);
    }
  }

  private issueNode(issue: FakeLinearIssue) {
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      archivedAt: issue.archivedAt,
      trashed: null,
      state: { id: issue.stateId, type: this.stateOf(issue.id).type },
      team: { id: issue.teamId },
      labels: {
        nodes: issue.labelIds.slice(0, 20).map((id) => {
          const label = this.labels.get(id)!;
          return { id, name: label.name, parent: label.parentId ? { id: label.parentId, name: this.labels.get(label.parentId)!.name } : null };
        }),
        pageInfo: { hasNextPage: issue.labelIds.length > 20 },
      },
    };
  }
}
