import { setTimeout as wait } from "node:timers/promises";
import { localWorkflowsRequested } from "@factory/core";
import { z } from "zod";

export const LINEAR_API = "https://api.linear.app/graphql";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The verify harness serves a fake Linear on a loopback port. Off Render, with local workflows requested, and only at a loopback address, so a stray value on a deploy changes nothing. */
export function linearEndpoint(env: Record<string, string | undefined>): string {
  const local = env.FACTORY_LOCAL_LINEAR_API_URL;
  return local && localWorkflowsRequested(env) && LOOPBACK.has(new URL(local).hostname) ? local : LINEAR_API;
}

const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;
const BACKOFF_MS = 250;
const PAGE = 50;

/**
 * conflict: a create under an id that exists. not_found: deleted, or out of the key's sight. auth: the key is revoked or lacks
 * access. outage: the path to Linear failed (5xx, a rate limit the retries outlasted, a timeout, a body that is not JSON).
 */
export type LinearErrorKind = "conflict" | "not_found" | "auth" | "refused" | "outage";

export class LinearError extends Error {
  override readonly name = "LinearError";
  constructor(
    message: string,
    readonly kind: LinearErrorKind,
  ) {
    super(message);
  }
}

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LinearClientOptions {
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  endpoint?: string;
}

export interface LinearLabel {
  id: string;
  name: string;
  /** The group's name, for a label inside a group such as `Repository`. */
  group: string | null;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  body: string;
  stateType: string;
  teamId: string;
  archived: boolean;
  labels: LinearLabel[];
}

export interface LinearPerson {
  id: string;
  name: string;
}

export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  /** Null for a comment an app or an integration wrote. */
  author: LinearPerson | null;
}

export interface LinearUser extends LinearPerson {
  active: boolean;
  guest: boolean;
  app: boolean;
}

export interface WorkspaceLabel {
  id: string;
  name: string;
  isGroup: boolean;
  parentId: string | null;
}

export interface Labeling {
  /** The latest time the label was added, and who added it; null when the history does not show a person adding it. */
  labeled: { at: string; by: LinearPerson } | null;
  /** The comments among `watch` that exist, with when each last changed. */
  comments: { id: string; updatedAt: string }[];
}

const GraphQLReply = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional(), type: z.string().optional(), userPresentableMessage: z.string().optional() }).optional() })).optional(),
});

const IssueNode = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  archivedAt: z.string().nullable(),
  trashed: z.boolean().nullable().optional(),
  state: z.object({ type: z.string() }),
  team: z.object({ id: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(), parent: z.object({ name: z.string() }).nullable() })) }),
});
const ISSUE_FIELDS = "id identifier title description archivedAt trashed state { type } team { id } labels { nodes { id name parent { name } } }";

const issueOf = (n: z.infer<typeof IssueNode>): LinearIssue => ({
  id: n.id,
  identifier: n.identifier,
  title: n.title,
  body: n.description ?? "",
  stateType: n.state.type,
  teamId: n.team.id,
  archived: n.archivedAt !== null || n.trashed === true,
  labels: n.labels.nodes.map((l) => ({ id: l.id, name: l.name, group: l.parent?.name ?? null })),
});

const Person = z.object({ id: z.string(), name: z.string() });
const Success = (field: string) => z.object({ [field]: z.object({ success: z.literal(true) }) });

const NOT_FOUND = /^(Could not find referenced|Entity not found)/;

function errorOf(status: number, errors: z.infer<typeof GraphQLReply>["errors"]): LinearError {
  const first = errors?.[0];
  const message = first?.extensions?.userPresentableMessage ?? first?.message ?? `Linear answered ${status}`;
  const code = first?.extensions?.code ?? "";
  if (code === "RATELIMITED" || status === 429 || status >= 500) return new LinearError(message, "outage");
  if (status === 401 || status === 403 || code === "AUTHENTICATION_ERROR" || code === "FORBIDDEN" || first?.extensions?.type === "authentication error") return new LinearError(message, "auth");
  if (first?.message.startsWith("conflict on insert")) return new LinearError(message, "conflict");
  if ([first?.message, first?.extensions?.userPresentableMessage].some((m) => m && NOT_FOUND.test(m))) return new LinearError(message, "not_found");
  return new LinearError(message, "refused");
}

/** A personal API key goes in `authorization` as it is, with no `Bearer`. Every write converges when replayed, so a reset after Linear applied it is safe to retry. */
export function linearClient(apiKey: string, { fetch: fetchImpl = fetch, sleep = (ms) => wait(ms), endpoint = LINEAR_API }: LinearClientOptions = {}) {
  async function send(body: string): Promise<{ status: number; json: unknown }> {
    for (let attempt = 1; ; attempt++) {
      let failure: LinearError;
      try {
        const res = await fetchImpl(endpoint, { method: "POST", headers: { authorization: apiKey, "content-type": "application/json" }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const json: unknown = await res.json().catch(() => null);
        const reply = GraphQLReply.safeParse(json);
        if (!reply.success || json === null) failure = new LinearError(`Linear answered ${res.status} with a body that is not GraphQL`, "outage");
        else if (!res.ok || reply.data.errors?.length) failure = errorOf(res.status, reply.data.errors);
        else return { status: res.status, json };
      } catch (error) {
        failure = new LinearError(error instanceof Error ? error.message : String(error), "outage");
      }
      if (failure.kind !== "outage" || attempt === ATTEMPTS) throw failure;
      await sleep(BACKOFF_MS * 2 ** (attempt - 1) * (0.5 + Math.random()));
    }
  }

  async function gql<T>(operation: string, query: string, variables: Record<string, unknown>, shape: z.ZodType<T>): Promise<T> {
    const { json } = await send(JSON.stringify({ operationName: operation, query, variables }));
    const data = shape.safeParse((json as { data?: unknown }).data);
    if (!data.success) throw new LinearError(`Linear's ${operation} answer has an unexpected shape`, "outage");
    return data.data;
  }

  async function orNull<T>(read: Promise<T>): Promise<T | null> {
    try {
      return await read;
    } catch (error) {
      if (error instanceof LinearError && error.kind === "not_found") return null;
      throw error;
    }
  }

  return {
    async viewer() {
      const data = await gql(
        "Viewer",
        "query Viewer { viewer { id name organization { id name urlKey } } }",
        {},
        z.object({ viewer: Person.extend({ organization: z.object({ id: z.string(), name: z.string(), urlKey: z.string() }) }) }),
      );
      return data.viewer;
    },

    async webhooks(): Promise<{ id: string; url: string }[]> {
      const data = await gql("Webhooks", "query Webhooks { webhooks(first: 100) { nodes { id url } } }", {}, z.object({ webhooks: z.object({ nodes: z.array(z.object({ id: z.string(), url: z.string().nullable() })) }) }));
      return data.webhooks.nodes.flatMap((n) => (n.url ? [{ id: n.id, url: n.url }] : []));
    },

    async createWebhook(input: { url: string; secret: string; label: string }): Promise<{ id: string }> {
      const data = await gql(
        "WebhookCreate",
        "mutation WebhookCreate($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id } } }",
        { input: { ...input, allPublicTeams: true, resourceTypes: ["Issue", "Comment"] } },
        z.object({ webhookCreate: z.object({ success: z.literal(true), webhook: z.object({ id: z.string() }) }) }),
      );
      return data.webhookCreate.webhook;
    },

    async updateWebhook(id: string, input: { secret: string; label: string }): Promise<void> {
      await gql(
        "WebhookUpdate",
        "mutation WebhookUpdate($id: String!, $input: WebhookUpdateInput!) { webhookUpdate(id: $id, input: $input) { success } }",
        { id, input: { ...input, enabled: true, resourceTypes: ["Issue", "Comment"] } },
        Success("webhookUpdate"),
      );
    },

    /** Workspace labels, the ones no team owns. */
    async workspaceLabels(): Promise<WorkspaceLabel[]> {
      const data = await gql(
        "WorkspaceLabels",
        "query WorkspaceLabels { issueLabels(first: 250, filter: { team: { null: true } }) { nodes { id name isGroup parent { id } } } }",
        {},
        z.object({ issueLabels: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(), isGroup: z.boolean(), parent: z.object({ id: z.string() }).nullable() })) }) }),
      );
      return data.issueLabels.nodes.map((n) => ({ id: n.id, name: n.name, isGroup: n.isGroup, parentId: n.parent?.id ?? null }));
    },

    async createLabel(input: { id: string; name: string; color: string; isGroup?: boolean }): Promise<void> {
      await gql("IssueLabelCreate", "mutation IssueLabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }", { input }, Success("issueLabelCreate"));
    },

    /** Null when the issue is deleted or out of the key's sight. */
    async issue(id: string): Promise<LinearIssue | null> {
      const data = await orNull(gql("Issue", `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id }, z.object({ issue: IssueNode })));
      return data ? issueOf(data.issue) : null;
    },

    /** The issues that still exist, archived and trashed ones included. A deleted issue is absent. */
    async issues(ids: readonly string[]): Promise<Map<string, LinearIssue>> {
      if (ids.length === 0) return new Map();
      const data = await gql(
        "IssuesById",
        `query IssuesById($ids: [ID!]) { issues(first: ${PAGE}, filter: { id: { in: $ids } }, includeArchived: true) { nodes { ${ISSUE_FIELDS} } } }`,
        { ids },
        z.object({ issues: z.object({ nodes: z.array(IssueNode) }) }),
      );
      return new Map(data.issues.nodes.map((n) => [n.id, issueOf(n)]));
    },

    /** Unstarted issues that carry `label`, a page at a time. */
    async readyIssues(label: string, after: string | null): Promise<{ issues: LinearIssue[]; next: string | null }> {
      const data = await gql(
        "ReadyIssues",
        `query ReadyIssues($label: String!, $after: String) { issues(first: ${PAGE}, after: $after, filter: { labels: { some: { name: { eqIgnoreCase: $label } } }, state: { type: { eq: "unstarted" } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { label, after },
        z.object({ issues: z.object({ nodes: z.array(IssueNode), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }),
      );
      return { issues: data.issues.nodes.map(issueOf), next: data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null };
    },

    async commentsSince(issueId: string, since: Date): Promise<LinearComment[]> {
      const data = await orNull(
        gql(
          "CommentsSince",
          `query CommentsSince($id: String!, $since: DateTimeOrDuration!) { issue(id: $id) { comments(first: 100, filter: { createdAt: { gt: $since } }) { nodes { id body createdAt user { id name } botActor { id } } } } }`,
          { id: issueId, since: since.toISOString() },
          z.object({ issue: z.object({ comments: z.object({ nodes: z.array(z.object({ id: z.string(), body: z.string(), createdAt: z.string(), user: Person.nullable(), botActor: z.unknown().nullable().optional() })) }) }) }),
        ),
      );
      return (data?.issue.comments.nodes ?? []).map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: c.botActor ? null : c.user }));
    },

    /** Who last added `labelId`, read from the issue's history, and which of the `watch` comments exist. */
    async labeling(issueId: string, labelId: string, watch: readonly string[]): Promise<Labeling> {
      const data = await gql(
        "Labeling",
        `query Labeling($id: String!, $watch: [ID!]) { issue(id: $id) { history(first: 100) { nodes { createdAt addedLabelIds actor { id name } botActor { id } } } comments(first: ${watch.length || 1}, filter: { id: { in: $watch } }) { nodes { id updatedAt } } } }`,
        { id: issueId, watch },
        z.object({
          issue: z.object({
            history: z.object({ nodes: z.array(z.object({ createdAt: z.string(), addedLabelIds: z.array(z.string()).nullable(), actor: Person.nullable(), botActor: z.unknown().nullable().optional() })) }),
            comments: z.object({ nodes: z.array(z.object({ id: z.string(), updatedAt: z.string() })) }),
          }),
        }),
      );
      const added = data.issue.history.nodes.filter((h) => h.addedLabelIds?.includes(labelId)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      const labeled = added?.actor && !added.botActor ? { at: added.createdAt, by: added.actor } : null;
      return { labeled, comments: data.issue.comments.nodes };
    },

    async user(id: string): Promise<LinearUser | null> {
      const data = await orNull(gql("User", "query User($id: String!) { user(id: $id) { id name active guest app } }", { id }, z.object({ user: Person.extend({ active: z.boolean(), guest: z.boolean(), app: z.boolean() }) })));
      return data?.user ?? null;
    },

    async createComment(input: { id: string; issueId: string; body: string }): Promise<void> {
      await gql("CommentCreate", "mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input }, Success("commentCreate"));
    },

    async updateComment(id: string, body: string): Promise<void> {
      await gql("CommentUpdate", "mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }", { id, input: { body } }, Success("commentUpdate"));
    },
  };
}

export type LinearClient = ReturnType<typeof linearClient>;
