# Linked accounts

A signed-in owner or member links their own Slack or Linear account on `/account`. The provider proves the account: Sign in with Slack (OpenID Connect) or Linear OAuth with the `read` scope. The factory stores the external user id, the workspace and a display name in `identity_links`, and stores no provider token. A link names who acts when a later Slack or Linear feature reads that account. It never signs anyone in. The card lists only sources the owner has connected (a `source_connections` row). A connected source without an OAuth client tells the person to ask the owner.

The flow lives in `apps/web/src/identity-links/`. The `Connect <Provider>` button posts to the `startLinking` server action, which issues a state bound to the session and to `link:<provider>`, with a single-use nonce in `verifications` that lives ten minutes, and redirects the browser to the provider. `GET /account/link/<provider>` only redirects to `/account#linked-accounts`. `GET /account/link/<provider>/callback` checks and consumes the state, exchanges the code, checks the workspace against the connection, calls `linkIdentity`, and redirects to `/account?link=<outcome>&provider=<provider>`. The action and the callback call `requirePrincipal()`.

## Sub-features

- `link-offer` shows a `Linked accounts` card with one row per connected source: `Connect <Provider>` when the source has an OAuth client, `Ask the owner to connect <Provider>.` when it has none. No row when nothing is connected and nothing is linked. A link proved in another workspace shows `Linked to another workspace` with `Reconnect`, and a connection that cannot be read shows its row as unavailable while the rest of the page works. Local for the offer; the other two are covered by `link-flow.test.ts`.
- `link-bind` links the account the provider proved and shows `Linked as <name>` with the notice `Your Slack account is linked.` Local, against the fake provider.
- `link-replay` refuses a replayed callback, another session's state and a tampered state as `bad_state`, before any code is exchanged. Local for the replay; the others are covered by `apps/web/src/identity-links/link-flow.test.ts`.
- `link-workspace` refuses an account in another workspace than the connected one (`wrong_workspace`) and links nothing. Local.
- `link-move` moves an account another user linked to whoever proves it (`moved`). Covered by `link-flow.test.ts` and `packages/db/src/identity-links.test.ts`.
- `link-disconnect` removes the person's own link for that provider with `Disconnect <Provider>`. Local.
- `link-member` lets a member link their own accounts the same way. Local.
- `link-linear-revoke` revokes the Linear token right after the viewer read. Local (the fake counts revoked tokens).
- `link-return` sends a signed-out visit to `/account#linked-accounts`, where Slack's `Link your account` button points, to `/sign-in?next=%2Faccount`, and sign-in returns there. A signed-in visit to `/account/link/slack` lands on `/account`. Local for the redirects; the return through GitHub's callback uses the `next` value as Better Auth's `callbackURL`.
- `link-resolve` makes a linked account act as the owner or an active member through `principalOfExternal`. A removed member's link stops resolving and a re-invite restores it. Covered by `packages/db/src/identity-links.test.ts`; nothing in the UI reads it yet.

## How to get to it (user POV)

- Choose the login (`Account`) in the header. Under `Linked accounts`, choose `Connect Slack` or `Connect Linear`, approve on the provider's page, and land back on `/account`.
- Choose `Disconnect Slack` to remove the link.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/account-links.ts` runs every local sub-feature, as the owner, as the member `hubot` and signed out.
- `serveFakeIdentity()` from `scripts/fake-identity.ts` serves `FakeIdentityProvider` on the run's `FACTORY_LOCAL_IDENTITY_URL`. Its authorize page approves at once as whoever `fake.signInAs(provider, account)` names. With no one signed in, it sends `error=access_denied`.
- `seedConnection(source, { oauth })` writes the `source_connections` row that `/setup/slack` and `/setup/linear` will write once they exist, with or without the fake's OAuth client.

Steps the check takes, each paired with `db.sh rows` on `identity_links`:

- `getByRole("list", { name: "Linked accounts" }).locator('li[data-provider="slack"]')` holds the row. Click `getByRole("button", { name: "Connect Slack" })` and wait for `/account?link=linked`.
- Read `getByRole("status")` for the outcome notice.
- Replay the recorded callback URL and expect the `The Slack link expired` notice.
- Click `getByRole("button", { name: "Disconnect Slack" })` and wait for the `Connect Slack` button again.

## Gotchas

- A link starts with a POST. Hydrated, Next follows the action's redirect with a hard navigation; before hydration the browser follows a 303, which `form-action` must allow.
- The fake leaves Slack tokens live, as Slack does; the factory never stores them. Only Linear's are revoked.
- The check invites `hubot`, so run it on a fresh run or before `members.ts`, which expects `hubot` uninvited.
