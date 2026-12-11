import { randomBytes } from "node:crypto";

export type FakeProvider = "slack" | "linear";
export interface FakeAccount {
  userId: string;
  workspaceId: string;
  name: string;
}

interface Grant {
  provider: FakeProvider;
  account: FakeAccount;
  clientId: string;
  redirectUri: string;
}

const AUTHORIZE: Record<string, FakeProvider> = { "slack.com/openid/connect/authorize": "slack", "linear.app/oauth/authorize": "linear" };

/**
 * Sign in with Slack (OpenID Connect) and Linear OAuth, as the account linking flow uses them. `authorize` stands in for the person
 * approving on the provider's page; `fetch` answers the server-side calls at the real endpoint URLs. A code works once, for the
 * client and redirect URI it was issued to, and a token works until it is revoked.
 */
export class FakeIdentityProvider {
  readonly clients = new Map<string, string>();
  readonly signedIn = new Map<FakeProvider, FakeAccount>();
  readonly live = new Map<string, { provider: FakeProvider; account: FakeAccount }>();
  readonly revoked: string[] = [];
  readonly authorizations: URL[] = [];
  private readonly codes = new Map<string, Grant>();

  addClient(clientId: string, clientSecret: string): this {
    this.clients.set(clientId, clientSecret);
    return this;
  }

  signInAs(provider: FakeProvider, account: FakeAccount): this {
    this.signedIn.set(provider, account);
    return this;
  }

  /** The redirect the provider sends the browser back with: a code, or `error=access_denied` when no one is signed in there. */
  authorize(url: string | URL): URL {
    const request = new URL(url);
    this.authorizations.push(request);
    const provider = AUTHORIZE[`${request.host}${request.pathname}`];
    if (!provider) throw new Error(`${request.href} is no authorize endpoint this fake serves`);
    const p = request.searchParams;
    const clientId = p.get("client_id") ?? "";
    const redirectUri = p.get("redirect_uri") ?? "";
    if (!this.clients.has(clientId) || p.get("response_type") !== "code" || !redirectUri) throw new Error(`a malformed authorize request: ${request.href}`);
    const back = new URL(redirectUri);
    back.searchParams.set("state", p.get("state") ?? "");
    const account = this.signedIn.get(provider);
    if (!account) {
      back.searchParams.set("error", "access_denied");
      return back;
    }
    const code = randomBytes(12).toString("hex");
    this.codes.set(code, { provider, account, clientId, redirectUri });
    back.searchParams.set("code", code);
    return back;
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const route = `${init.method ?? "GET"} ${url.host}${url.pathname}`;
    const bearer = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    switch (route) {
      case "POST slack.com/api/openid.connect.token": {
        const grant = this.redeem("slack", new URLSearchParams(String(init.body)));
        return grant ? Response.json({ ok: true, access_token: this.issue(grant), token_type: "Bearer", id_token: "unverified" }) : Response.json({ ok: false, error: "invalid_code" });
      }
      case "POST slack.com/api/openid.connect.userInfo":
      case "GET slack.com/api/openid.connect.userInfo": {
        const token = this.live.get(bearer);
        if (token?.provider !== "slack") return Response.json({ ok: false, error: "invalid_auth" });
        const { account } = token;
        return Response.json({ ok: true, sub: account.userId, "https://slack.com/user_id": account.userId, "https://slack.com/team_id": account.workspaceId, name: account.name });
      }
      case "POST api.linear.app/oauth/token": {
        const grant = this.redeem("linear", new URLSearchParams(String(init.body)));
        return grant ? Response.json({ access_token: this.issue(grant), token_type: "Bearer", expires_in: 86_399, scope: "read" }) : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      case "POST api.linear.app/graphql": {
        const token = this.live.get(bearer);
        if (token?.provider !== "linear") return Response.json({ errors: [{ message: "Authentication required" }] }, { status: 401 });
        const { account } = token;
        return Response.json({ data: { viewer: { id: account.userId, name: account.name, displayName: account.name.toLowerCase(), organization: { id: account.workspaceId } } } });
      }
      case "POST api.linear.app/oauth/revoke": {
        if (!this.live.delete(bearer)) return new Response("unknown token", { status: 400 });
        this.revoked.push(bearer);
        return new Response(null, { status: 200 });
      }
      default:
        return new Response(`the fake identity provider does not serve ${route}`, { status: 404 });
    }
  };

  private redeem(provider: FakeProvider, form: URLSearchParams): Grant | null {
    const code = form.get("code") ?? "";
    const grant = this.codes.get(code);
    this.codes.delete(code);
    const clientId = form.get("client_id") ?? "";
    const matches =
      grant?.provider === provider && grant.clientId === clientId && this.clients.get(clientId) === form.get("client_secret") && grant.redirectUri === form.get("redirect_uri");
    return matches ? grant : null;
  }

  private issue(grant: Grant): string {
    const token = `${grant.provider}-token-${randomBytes(8).toString("hex")}`;
    this.live.set(token, { provider: grant.provider, account: grant.account });
    return token;
  }
}
