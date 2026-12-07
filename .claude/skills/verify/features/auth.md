# Sign-in and the owner gate

The owner named at deploy (`FACTORY_OWNER_GITHUB_LOGIN`) and the members the owner invited can use the dashboard. A signed-out visitor is sent to `/sign-in` from every page, and every API and live stream answers 401. The first owner sign-in binds the owner to that GitHub account id. An invited login joins through its invite link ([members](./members.md)), and every other account is refused.

One admission check decides this. `admit()` in `apps/web/src/auth.ts` runs in the proxy, the live streams and the lens route. Pages and server actions call `requirePrincipal()`, or `requireCan(action)` for owner-only surfaces, from `apps/web/src/principal.ts`. They share one admission per request (React `cache()`), so a layout and its page run it once. A Better Auth `session.create.before` hook runs the same rule through `admitUser()`, so no session is ever created for a person who is not admitted.

## Sub-features

- `auth-redirect` sends every dashboard page to `/sign-in` when signed out. Local.
- `auth-401` answers 401 on `/api/board/stream`, `/api/activity/stream`, `/api/jobs/<id>/stream` and `/api/jobs/<id>/lens/<kind>` when signed out. Local.
- `auth-public` leaves `/api/health` and `/api/github/webhook` public. Local.
- `auth-bind` binds the owner on first sign-in. Local (`up.sh` does it, and `doctor.sh` checks the binding).
- `auth-refuse` refuses a GitHub account that is neither the owner nor a member and leaves no session behind. Local.
- `auth-no-linking` refuses a GitHub account whose verified email matches an existing user with `account_not_linked`, instead of attaching it to that user. Covered by `apps/web/src/auth.test.ts`; the local sign-in script cannot set a GitHub email.
- `auth-refuse-invite` explains `invite_invalid` and `invite_expired` on `/sign-in/error`. Local ([members](./members.md)).
- `auth-signout` ends the session with `Sign out`. Local.
- `auth-owner-nav` shows `Connect` and `GitHub App` in the header only to a role that may `change_settings`, and `Members` only to a role that may `manage_members`. The owner sees all three, a member none. Local.

## How to get to it (user POV)

- Open any page while signed out.
- Choose `Sign out` in the header.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/auth-gate.ts` runs the first three sub-features.

- **Redirects and 401s.** `openDashboard("auth", { as: "anonymous" })`, then `page.goto` each page and `page.request.get(path, { maxRedirects: 0 })` each stream. Pages land on `/sign-in`, streams return 401, and `/api/health` returns 200.
- **Refused account.** Before any invite, run `bun .claude/skills/verify/scripts/sign-in.ts /tmp/hubot.json hubot` with the run's env loaded (`set -a; . .verify/current/env; set +a`). It exits 1 with `sign-in as hubot was refused: 302 /sign-in/error?error=not_invited`. `db.sh sql "select count(*) from sessions"` is unchanged.
- **Sign out.** As the owner, click `getByRole("button", { name: "Sign out" })`. The page lands on `/sign-in`, and a reload of `/` redirects again.

## Gotchas

- The sign-in helper fakes GitHub's OAuth responses inside its own process. The dashboard never calls GitHub, so no GitHub OAuth app is needed.
- Sign-out deletes the session row. Run `sign-in.ts .verify/current/owner.json` again before you drive as the owner.
