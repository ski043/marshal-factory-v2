import { createHmac, randomBytes } from "node:crypto";

export interface FakeSlackPost {
  channel: string;
  ts: string;
  text: string;
  blocks: unknown[];
  metadata: { event_type: string; event_payload: Record<string, unknown> } | null;
}

export interface SignOptions {
  at?: number;
  secret?: string;
}

const counter = { n: 0 };

const LIMITS = { blocks: 50, text: 40_000, header: 150, section: 3_000, button: 75, elements: 25 } as const;

type Block = { type?: string; text?: { text?: string }; elements?: { type?: string; text?: { text?: string } }[] };

export function blockProblem(text: string, blocks: unknown[]): string | null {
  if (text.length > LIMITS.text) return `text is ${text.length} characters`;
  if (blocks.length > LIMITS.blocks) return `${blocks.length} blocks`;
  for (const block of blocks as Block[]) {
    const length = block.text?.text?.length ?? 0;
    if (block.type === "header" && length > LIMITS.header) return `a header of ${length} characters`;
    if (block.type === "section" && length > LIMITS.section) return `a section of ${length} characters`;
    if (block.type === "actions" && (block.elements?.length ?? 0) > LIMITS.elements) return `${block.elements?.length} actions`;
    for (const element of block.elements ?? []) if (element.type === "button" && (element.text?.text?.length ?? 0) > LIMITS.button) return `a button of ${element.text?.text?.length} characters`;
  }
  return null;
}
const nextTs = () => `${Math.floor(Date.now() / 1000)}.${String(++counter.n % 1_000_000).padStart(6, "0")}`;
export const triggerId = () => `${Date.now()}.${1000 + ++counter.n}.${randomBytes(8).toString("hex")}`;

export class FakeSlack {
  readonly responses: { url: string; body: Record<string, unknown> }[] = [];
  readonly posts: FakeSlackPost[] = [];
  readonly updates: FakeSlackPost[] = [];
  readonly calls: string[] = [];
  readonly dms = new Map<string, string>();
  readonly deleted: FakeSlackPost[] = [];
  /** Channels the bot is in. A DM always has the bot in it. */
  readonly joined = new Set<string>();
  private readonly privateChannels = new Set<string>();
  private readonly rateLimited = new Map<string, number>();
  private readonly failing = new Map<string, string>();

  readonly signingSecret = "0123456789abcdef0123456789abcdef";
  readonly team = { id: "T0FACTORY", domain: "factory-team", name: "Factory Team" };
  readonly botToken = "xoxb-fake-bot-token-0001";
  readonly botUserId = "U0FACTORYBOT";

  constructor(readonly origin = "http://factory.test") {}

  sign(path: string, body: string, options: SignOptions = {}): Request {
    const at = String(options.at ?? Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", options.secret ?? this.signingSecret).update(`v0:${at}:${body}`).digest("hex")}`;
    return new Request(new URL(path, this.origin).href, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": at, "x-slack-signature": signature },
      body,
    });
  }

  responseUrl(): string {
    return `https://hooks.slack.com/actions/${this.team.id}/${++counter.n}/${randomBytes(12).toString("hex")}`;
  }

  command(user: string, text = "", options: SignOptions & { trigger?: string; team?: string } = {}): Request {
    const form = new URLSearchParams({
      token: "deprecated",
      team_id: options.team ?? this.team.id,
      team_domain: this.team.domain,
      channel_id: "C0GENERAL",
      user_id: user,
      command: "/factory",
      text,
      trigger_id: options.trigger ?? triggerId(),
      response_url: this.responseUrl(),
    });
    return this.sign("/api/slack/commands", form.toString(), options);
  }

  interaction(payload: Record<string, unknown>, options: SignOptions = {}): Request {
    return this.sign("/api/slack/interactions", new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), options);
  }

  shortcut(user: string, message: { channel: string; ts: string; text: string }, options: SignOptions & { trigger?: string } = {}): Request {
    return this.interaction(
      {
        type: "message_action",
        callback_id: "send_to_factory",
        team: { id: this.team.id, domain: this.team.domain },
        user: { id: user },
        channel: { id: message.channel },
        message: { type: "message", ts: message.ts, text: message.text },
        message_ts: message.ts,
        trigger_id: options.trigger ?? triggerId(),
        response_url: this.responseUrl(),
      },
      options,
    );
  }

  blockAction(
    user: string,
    action: { action_id: string; value?: string; block_id?: string },
    values: Record<string, Record<string, Record<string, unknown>>> = {},
    options: SignOptions & { trigger?: string; container?: Record<string, unknown> } = {},
  ): Request {
    return this.interaction(
      {
        type: "block_actions",
        team: { id: this.team.id, domain: this.team.domain },
        user: { id: user },
        trigger_id: options.trigger ?? triggerId(),
        response_url: this.responseUrl(),
        container: options.container ?? { type: "message", is_ephemeral: true },
        actions: [{ type: "button", action_ts: "1700000000.000001", ...action }],
        state: { values },
      },
      options,
    );
  }

  rateLimit(method: string, seconds: number, times = 1): this {
    this.rateLimited.set(method, times);
    this.failing.set(`429:${method}`, String(seconds));
    return this;
  }

  fail(method: string, error: string | null): this {
    if (error === null) this.failing.delete(method);
    else this.failing.set(method, error);
    return this;
  }

  /** A private channel. The app is in it only if `invited`; it cannot join one itself. */
  privateChannel(id: string, invited: boolean): this {
    this.privateChannels.add(id);
    if (invited) this.joined.add(id);
    else this.joined.delete(id);
    return this;
  }

  /** Puts a message straight into a channel, as another poster or a run that died before it stored the ts. */
  inject(channel: string, metadata: FakeSlackPost["metadata"] = null, text = "someone else"): FakeSlackPost {
    const post = { channel, ts: nextTs(), text, blocks: [], metadata };
    this.posts.push(post);
    return post;
  }

  private member(channel: string): boolean {
    return channel.startsWith("D") || this.joined.has(channel);
  }

  shown(channel: string, ts: string): FakeSlackPost | undefined {
    return [...this.updates].reverse().find((m) => m.channel === channel && m.ts === ts) ?? this.posts.find((m) => m.channel === channel && m.ts === ts);
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.host === "hooks.slack.com") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const problem = blockProblem(String(body.text ?? ""), (body.blocks as unknown[] | undefined) ?? []);
      if (problem) return new Response(`invalid_blocks: ${problem}`, { status: 400 });
      this.responses.push({ url: url.href, body });
      return new Response("ok");
    }
    if (url.host !== "slack.com" || !url.pathname.startsWith("/api/")) return new Response(`the fake Slack does not serve ${url.href}`, { status: 404 });
    const method = url.pathname.slice("/api/".length);
    this.calls.push(method);
    const limited = this.rateLimited.get(method) ?? 0;
    if (limited > 0) {
      this.rateLimited.set(method, limited - 1);
      return new Response("rate limited", { status: 429, headers: { "retry-after": this.failing.get(`429:${method}`) ?? "1" } });
    }
    if (new Headers(init.headers).get("authorization") !== `Bearer ${this.botToken}`) return Response.json({ ok: false, error: "invalid_auth" });
    const error = this.failing.get(method);
    if (error) return Response.json({ ok: false, error });
    const form = new URLSearchParams(String(init.body ?? ""));
    if (form.has("blocks") && blockProblem(form.get("text") ?? "", JSON.parse(form.get("blocks") as string) as unknown[])) return Response.json({ ok: false, error: "invalid_blocks" });
    return Response.json({ ok: true, ...this.serve(method, form) });
  };

  private serve(method: string, form: URLSearchParams): Record<string, unknown> {
    const message = (ts: string, channel: string): FakeSlackPost => ({
      channel,
      ts,
      text: form.get("text") ?? "",
      blocks: JSON.parse(form.get("blocks") ?? "[]") as unknown[],
      metadata: form.get("metadata") ? (JSON.parse(form.get("metadata") as string) as FakeSlackPost["metadata"]) : null,
    });
    switch (method) {
      case "auth.test":
        return { team_id: this.team.id, team: this.team.name, user_id: this.botUserId, url: `https://${this.team.domain}.slack.com/` };
      case "conversations.open": {
        const user = form.get("users") ?? "";
        if (!this.dms.has(user)) this.dms.set(user, `D${user.slice(1)}`);
        return { channel: { id: this.dms.get(user) } };
      }
      case "conversations.join": {
        const channel = form.get("channel") ?? "";
        if (this.privateChannels.has(channel)) return { ok: false, error: "method_not_supported_for_channel_type" };
        this.joined.add(channel);
        return { channel: { id: channel } };
      }
      case "chat.postMessage": {
        const channel = form.get("channel") ?? "";
        if (this.privateChannels.has(channel) && !this.member(channel)) return { ok: false, error: "channel_not_found" };
        const posted = message(nextTs(), channel);
        this.posts.push(posted);
        return { channel: posted.channel, ts: posted.ts };
      }
      case "chat.update": {
        const channel = form.get("channel") ?? "";
        const ts = form.get("ts") ?? "";
        if (!this.posts.some((p) => p.channel === channel && p.ts === ts)) return { ok: false, error: "message_not_found" };
        this.updates.push(message(ts, channel));
        return { channel, ts };
      }
      case "chat.delete": {
        const channel = form.get("channel") ?? "";
        const at = this.posts.findIndex((p) => p.channel === channel && p.ts === form.get("ts"));
        if (at < 0) return { ok: false, error: "message_not_found" };
        this.deleted.push(...this.posts.splice(at, 1));
        return { channel, ts: form.get("ts") };
      }
      case "conversations.history": {
        const channel = form.get("channel") ?? "";
        if (!this.member(channel)) return { ok: false, error: this.privateChannels.has(channel) ? "channel_not_found" : "not_in_channel" };
        const oldest = Number(form.get("oldest") ?? 0);
        const limit = Number(form.get("limit") ?? 100);
        const from = Number(form.get("cursor") ?? 0);
        const withMetadata = form.get("include_all_metadata") === "true";
        const all = this.posts
          .filter((p) => p.channel === channel && Number(p.ts) >= oldest)
          .reverse()
          .map((p) => ({ type: "message", ts: p.ts, text: p.text, bot_id: "B0FACTORY", ...(withMetadata && p.metadata ? { metadata: p.metadata } : {}) }));
        const more = from + limit < all.length;
        return { messages: all.slice(from, from + limit), has_more: more, ...(more ? { response_metadata: { next_cursor: String(from + limit) } } : {}) };
      }
      default:
        return { ok: false, error: "unknown_method" };
    }
  }
}
