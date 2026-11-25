import { createHash, createVerify, generateKeyPairSync, type KeyObject } from "node:crypto";

type Level = "read" | "write";
type Permissions = Record<string, Level>;
type Entry = { mode: string; sha: string };
type Person = { name: string; email: string };
type Signer = "web-flow" | null;
type Commit = { tree: string; parents: string[]; message: string; author: Person; committer: Person; signer: Signer };
type Pull = { repo: string; number: number; head: string; base: string; title: string; body: string; state: "open" | "closed" };
type Token = { installation: number; repositories: string[]; permissions: Permissions };
export type Throttle = { status: 403 | 429; retryAfterSeconds?: number; resetAt?: number };
export type FakeFile = string | { mode: "100644" | "100755" | "120000"; content: string };
export const HUMAN: Person = { name: "A Reviewer", email: "1234+reviewer@users.noreply.github.com" };
export const WEB_FLOW: Person = { name: "GitHub", email: "noreply@github.com" };

const APP_PERMISSIONS: Permissions = { contents: "write", pull_requests: "write", checks: "read", metadata: "read" };
const sha1 = (value: string | Buffer) => createHash("sha1").update(value).digest("hex");
const gitBlobSha = (content: Buffer) => createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
const allows = (granted: Level | undefined, needed: Level) => granted === "write" || granted === needed;

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors?: unknown[],
  ) {
    super(message);
  }
}

export class FakeGitHub {
  readonly appId = "424242";
  readonly slug = "marshal-factory-test";
  readonly bot: Person = { name: `${this.slug}[bot]`, email: `9000001+${this.slug}[bot]@users.noreply.github.com` };
  readonly privateKey: string;
  private readonly publicKey: KeyObject;
  readonly calls: { method: string; path: string }[] = [];
  readonly minted: Token[] = [];
  readonly installations = new Map<string, number>();
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, Map<string, Entry>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly manifestCodes = new Map<string, Record<string, unknown>>();
  readonly tokenThrottles: Throttle[] = [];
  /** Like GitHub on a repo past 100,000 entries, a recursive tree listing stops after this many and says `truncated`. */
  treeListingLimit = Number.POSITIVE_INFINITY;
  private readonly tokens = new Map<string, Token>();
  private serial = 0;
  now = () => Date.now();

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    this.publicKey = publicKey;
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    const parsed = new URL(url);
    this.calls.push({ method, path: parsed.pathname + parsed.search });
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    const throttle = authorization.startsWith("token ") ? this.tokenThrottles.shift() : undefined;
    if (throttle) {
      const headers: Record<string, string> = {};
      if (throttle.retryAfterSeconds !== undefined) headers["retry-after"] = String(throttle.retryAfterSeconds);
      if (throttle.resetAt !== undefined) Object.assign(headers, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(throttle.resetAt) });
      return Response.json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { status: throttle.status, headers });
    }
    try {
      const [status, result] = this.route(method, parsed, body, authorization);
      return status === 204 ? new Response(null, { status }) : Response.json(result, { status });
    } catch (error) {
      if (error instanceof Refusal) return Response.json({ message: error.message, ...(error.errors ? { errors: error.errors } : {}) }, { status: error.status });
      throw error;
    }
  };

  writes() {
    return this.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/access_tokens"));
  }

  seedRepo(repo: string, files: Record<string, FakeFile>, installation: number | null = 1, realLocalSha?: string): string {
    if (installation !== null) this.installations.set(repo, installation);
    const tree = this.storeTree(new Map(Object.entries(files).map(([path, file]) => [path, this.storeFile(file)])));
    const commit: Commit = { tree, parents: [], message: "initial", author: HUMAN, committer: HUMAN, signer: null };
    const sha = realLocalSha ?? this.storeCommit(commit);
    if (realLocalSha) this.commits.set(realLocalSha, commit);
    this.refs.set(`${repo}#main`, sha);
    return sha;
  }

  pushAsHuman(repo: string, branch: string, files: Record<string, FakeFile>, options: { message?: string; claimedAs?: Person; viaWebEditor?: boolean } = {}): string {
    const parent = this.refs.get(`${repo}#${branch}`) ?? this.refs.get(`${repo}#main`) ?? "";
    const tree = new Map(this.trees.get(this.commits.get(parent)?.tree ?? ""));
    for (const [path, file] of Object.entries(files)) tree.set(path, this.storeFile(file));
    const author = options.claimedAs ?? HUMAN;
    const sha = this.storeCommit({
      tree: this.storeTree(tree),
      parents: [parent],
      message: options.message ?? "a human commit",
      author,
      committer: options.viaWebEditor ? WEB_FLOW : author,
      signer: options.viaWebEditor ? "web-flow" : null,
    });
    this.refs.set(`${repo}#${branch}`, sha);
    return sha;
  }

  filesAt(commitSha: string): Record<string, { mode: string; content: string }> {
    const tree = this.trees.get(this.commits.get(commitSha)?.tree ?? "") ?? new Map<string, Entry>();
    return Object.fromEntries([...tree].map(([path, entry]) => [path, { mode: entry.mode, content: this.blobs.get(entry.sha)?.toString() ?? "" }]));
  }

  private storeFile(file: FakeFile): Entry {
    const { mode, content } = typeof file === "string" ? { mode: "100644", content: file } : file;
    const bytes = Buffer.from(content);
    const sha = gitBlobSha(bytes);
    this.blobs.set(sha, bytes);
    return { mode, sha };
  }

  private storeTree(entries: Map<string, Entry>): string {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
    const sha = sha1(JSON.stringify(sorted));
    this.trees.set(sha, new Map(sorted));
    return sha;
  }

  private storeCommit(commit: Commit): string {
    const sha = sha1(JSON.stringify({ ...commit, serial: this.serial++ }));
    this.commits.set(sha, commit);
    return sha;
  }

  private route(method: string, url: URL, body: Record<string, unknown>, authorization: string): [number, unknown] {
    const path = url.pathname.split("/").map(decodeURIComponent);
    const at = (pattern: string) => {
      const parts = pattern.split("/");
      if (parts.at(-1) === "**" ? path.length < parts.length - 1 : parts.length !== path.length) return null;
      const captured: string[] = [];
      for (const [index, part] of parts.entries()) {
        if (part === "**") return [...captured, path.slice(index).join("/")];
        if (part === "*") captured.push(path[index] ?? "");
        else if (part !== path[index]) return null;
      }
      return captured;
    };

    let match: string[] | null;
    if (method === "POST" && (match = at("/app-manifests/*/conversions"))) return this.convert(match[0] ?? "");
    if (method === "GET" && at("/app/installations")) {
      this.verifyJwt(authorization);
      return [200, [...new Set(this.installations.values())].map((id) => ({ id, account: { login: "ski043" } }))];
    }
    if (method === "GET" && at("/app")) {
      this.verifyJwt(authorization);
      return [200, { id: Number(this.appId), slug: this.slug, name: "Marshal Factory (test)" }];
    }
    if (method === "POST" && (match = at("/app/installations/*/access_tokens"))) return this.mint(Number(match[0]), body, authorization);
    if (method === "DELETE" && at("/installation/token")) {
      if (!this.tokens.delete(authorization.replace(/^token /, ""))) throw new Refusal(401, "Bad credentials");
      return [204, undefined];
    }
    if (method === "GET" && (match = at("/repos/*/*/installation"))) {
      this.verifyJwt(authorization);
      const id = this.installations.get(`${match[0]}/${match[1]}`);
      if (id === undefined) throw new Refusal(404, "Not Found");
      return [200, { id }];
    }

    const repoMatch = at("/repos/*/*/**");
    if (!repoMatch) throw new Refusal(404, `no route for ${method} ${url.pathname}`);
    const [owner = "", name = "", rest = ""] = repoMatch;
    const repo = `${owner}/${name}`;
    if (rest.startsWith("git/")) {
      const token = this.authorize(authorization, repo, "contents", method === "GET" ? "read" : "write");
      return this.git(method, repo, rest.slice(4), body, token);
    }
    if (rest === "pulls") {
      const token = this.authorize(authorization, repo, "pull_requests", method === "GET" ? "read" : "write");
      if (method === "POST" && !allows(token.permissions.contents, "read")) {
        throw new Refusal(422, "Validation Failed", [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }]);
      }
      return this.pullsRoute(method, repo, url.searchParams, body);
    }
    throw new Refusal(404, `no route for ${method} ${url.pathname}`);
  }

  private convert(code: string): [number, unknown] {
    const registration = this.manifestCodes.get(code);
    if (!registration) throw new Refusal(404, "Not Found");
    this.manifestCodes.delete(code);
    return [201, registration];
  }

  private verifyJwt(authorization: string) {
    const [header, payload, signature] = authorization.replace(/^Bearer /, "").split(".");
    if (!header || !payload || !signature) throw new Refusal(401, "A JSON web token could not be decoded");
    const valid = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(this.publicKey, signature, "base64url");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss?: string; exp?: number; iat?: number };
    const now = this.now() / 1000;
    if (!valid || claims.iss !== this.appId || (claims.exp ?? 0) < now || (claims.exp ?? 0) - (claims.iat ?? 0) > 600) {
      throw new Refusal(401, "'Expiration time' claim ('exp') is invalid or the signature does not match");
    }
  }

  private mint(installation: number, body: Record<string, unknown>, authorization: string): [number, unknown] {
    this.verifyJwt(authorization);
    const permissions = (body.permissions ?? APP_PERMISSIONS) as Permissions;
    for (const [name, level] of Object.entries(permissions)) {
      if (!allows(APP_PERMISSIONS[name], level)) throw new Refusal(422, `The permissions requested are not granted to this installation: ${name}`);
    }
    const repositories = (body.repositories ?? []) as string[];
    const token: Token = { installation, repositories, permissions: { ...permissions, metadata: "read" } };
    const value = `ghs_fake${this.tokens.size}`;
    this.tokens.set(value, token);
    this.minted.push(token);
    return [201, { token: value, expires_at: new Date(this.now() + 3_600_000).toISOString(), permissions: token.permissions }];
  }

  private authorize(authorization: string, repo: string, permission: string, level: Level) {
    const token = this.tokens.get(authorization.replace(/^token /, ""));
    if (!token) throw new Refusal(401, "Bad credentials");
    const name = repo.slice(repo.indexOf("/") + 1);
    if (!token.repositories.includes(name) || this.installations.get(repo) !== token.installation) throw new Refusal(404, "Not Found");
    if (!allows(token.permissions[permission], level)) throw new Refusal(403, "Resource not accessible by integration");
    return token;
  }

  private guardWorkflows(token: Token, sha: string) {
    if (allows(token.permissions.workflows, "write")) return;
    const commit = this.commits.get(sha);
    const after = this.trees.get(commit?.tree ?? "") ?? new Map<string, Entry>();
    const before = this.trees.get(this.commits.get(commit?.parents[0] ?? "")?.tree ?? "") ?? new Map<string, Entry>();
    const changed = [...new Set([...after.keys(), ...before.keys()])].filter((path) => after.get(path)?.sha !== before.get(path)?.sha || after.get(path)?.mode !== before.get(path)?.mode);
    const workflow = changed.find((path) => path.startsWith(".github/workflows/"));
    if (workflow) throw new Refusal(422, `refusing to allow a GitHub App to create or update workflow \`${workflow}\` without \`workflows\` permission`);
  }

  private git(method: string, repo: string, rest: string, body: Record<string, unknown>, token: Token): [number, unknown] {
    if (method === "POST" && rest === "blobs") {
      const bytes = Buffer.from(String(body.content), body.encoding === "base64" ? "base64" : "utf8");
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return [201, { sha }];
    }
    if (method === "POST" && rest === "trees") {
      const base = this.trees.get(String(body.base_tree));
      if (!base) throw new Refusal(422, "base_tree is not a tree");
      const tree = new Map(base);
      for (const entry of body.tree as ({ path: string; mode: string } & ({ sha: string | null } | { content: string }))[]) {
        if ("content" in entry) tree.set(entry.path, this.storeFile({ mode: entry.mode as "100644", content: entry.content }));
        else if (entry.sha === null) tree.delete(entry.path);
        else if (!this.blobs.has(entry.sha)) throw new Refusal(422, `blob ${entry.sha} does not exist`);
        else tree.set(entry.path, { mode: entry.mode, sha: entry.sha });
      }
      return [201, { sha: this.storeTree(tree) }];
    }
    if (method === "POST" && rest === "commits") {
      const custom = body.author !== undefined || body.committer !== undefined || body.signature !== undefined;
      const author = (body.author as Person | undefined) ?? this.bot;
      const commit: Commit = {
        tree: String(body.tree),
        parents: body.parents as string[],
        message: String(body.message),
        author,
        committer: (body.committer as Person | undefined) ?? (custom ? author : WEB_FLOW),
        signer: custom ? null : "web-flow",
      };
      if (!this.trees.has(commit.tree) || commit.parents.some((parent) => !this.commits.has(parent))) throw new Refusal(422, "tree or parent missing");
      return [201, { sha: this.storeCommit(commit) }];
    }
    if (method === "GET" && rest.startsWith("trees/")) {
      const sha = rest.slice("trees/".length);
      const tree = this.trees.get(sha);
      if (!tree) throw new Refusal(404, "Not Found");
      const entries = [...tree].map(([path, entry]) => ({ path, mode: entry.mode, type: "blob", sha: entry.sha }));
      return [200, { sha, tree: entries.slice(0, this.treeListingLimit), truncated: entries.length > this.treeListingLimit }];
    }
    if (method === "GET" && rest.startsWith("blobs/")) {
      const sha = rest.slice("blobs/".length);
      const bytes = this.blobs.get(sha);
      if (!bytes) throw new Refusal(404, "Not Found");
      return [200, { sha, size: bytes.length, content: bytes.toString("base64"), encoding: "base64" }];
    }
    if (method === "GET" && rest.startsWith("commits/")) {
      const sha = rest.slice("commits/".length);
      const commit = this.commits.get(sha);
      if (!commit) throw new Refusal(404, "Not Found");
      return [
        200,
        {
          sha,
          tree: { sha: commit.tree },
          message: commit.message,
          author: { ...commit.author, date: "2026-11-24T00:00:00Z" },
          committer: { ...commit.committer, date: "2026-11-24T00:00:00Z" },
          parents: commit.parents.map((parent) => ({ sha: parent })),
          verification: commit.signer
            ? { verified: true, reason: "valid", signature: "-----BEGIN PGP SIGNATURE-----\n…\n-----END PGP SIGNATURE-----", payload: commit.message, verified_at: "2026-11-24T00:00:00Z" }
            : { verified: false, reason: "unsigned", signature: null, payload: null, verified_at: null },
        },
      ];
    }
    if (method === "GET" && rest.startsWith("ref/heads/")) {
      const branch = rest.slice("ref/heads/".length);
      const sha = this.refs.get(`${repo}#${branch}`);
      if (!sha) throw new Refusal(404, "Not Found");
      return [200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } }];
    }
    if (method === "POST" && rest === "refs") {
      const branch = String(body.ref).replace(/^refs\/heads\//, "");
      if (this.refs.has(`${repo}#${branch}`)) throw new Refusal(422, "Reference already exists");
      this.guardWorkflows(token, String(body.sha));
      this.refs.set(`${repo}#${branch}`, String(body.sha));
      return [201, { ref: body.ref, object: { sha: body.sha, type: "commit" } }];
    }
    if (method === "PATCH" && rest.startsWith("refs/heads/")) {
      const branch = rest.slice("refs/heads/".length);
      const key = `${repo}#${branch}`;
      const current = this.refs.get(key);
      if (!current) throw new Refusal(422, "Reference does not exist");
      if (body.force !== true && !this.descends(String(body.sha), current)) throw new Refusal(422, "Update is not a fast forward");
      this.guardWorkflows(token, String(body.sha));
      this.refs.set(key, String(body.sha));
      return [200, { ref: `refs/heads/${branch}`, object: { sha: body.sha, type: "commit" } }];
    }
    throw new Refusal(404, `no git route for ${method} ${rest}`);
  }

  private descends(sha: string, ancestor: string): boolean {
    if (sha === ancestor) return true;
    return (this.commits.get(sha)?.parents ?? []).some((parent) => this.descends(parent, ancestor));
  }

  private pullsRoute(method: string, repo: string, query: URLSearchParams, body: Record<string, unknown>): [number, unknown] {
    const view = (pull: Pull) => ({ number: pull.number, html_url: `https://github.com/${repo}/pull/${pull.number}`, title: pull.title });
    if (method === "GET") {
      const head = query.get("head")?.split(":")[1];
      const base = query.get("base");
      const state = query.get("state") ?? "open";
      return [200, this.pulls.filter((p) => p.repo === repo && (!head || p.head === head) && (!base || p.base === base) && p.state === state).map(view)];
    }
    const head = String(body.head);
    if (String(body.title).trim() === "") throw new Refusal(422, "title can't be blank");
    if (String(body.title).length > 256) throw new Refusal(422, "title is too long (maximum is 256 characters)");
    if (String(body.body).length > 65_536) throw new Refusal(422, "body is too long (maximum is 65536 characters)");
    if (!this.refs.has(`${repo}#${head}`)) throw new Refusal(422, "head does not exist");
    if (this.pulls.some((p) => p.repo === repo && p.head === head && p.state === "open")) throw new Refusal(422, "A pull request already exists");
    const pull: Pull = { repo, number: this.pulls.length + 1, head, base: String(body.base), title: String(body.title), body: String(body.body), state: "open" };
    this.pulls.push(pull);
    return [201, view(pull)];
  }
}
