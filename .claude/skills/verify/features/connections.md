# Connections

The Connect page lists the harnesses a job can run on and lets the owner save an API key, paste a Claude `claude setup-token` token, or start a subscription sign-in for each provider. Saved keys are sealed and never shown again. The job form disables a harness that has no connection.

## Sub-features

- `conn-list` shows Claude Code as `Server key` until it has a connection, and Codex, Cursor and Grok Build as `Not connected`. Every card that offers a subscription shows the licence notice (`[data-subscription-terms]`). Local.
- `conn-token` saves a Claude setup token, refuses an API key pasted in its place, and shows `Subscription · token ending <last 4>`. A Claude job then records `credential: subscription` on `turn.started`, `cost_usd` null on `turn.ended`. The job page shows `Subscription`, and the turn, header, board card, `/jobs` and `/spend` show its tokens or `not metered`, never a dollar amount. Local.
- `conn-key` saves an API key and marks the provider connected. Local.
- `conn-form` enables the harness in the job form's `Harness` combobox once its provider is connected. Local.
- `conn-login` runs a device-code or browser sign-in (`Sign in with ChatGPT`, `Sign in with Cursor`, `Sign in with Grok`) through the `connectLogin` task. Render only.

## How to get to it (user POV)

- Choose `Connect` in the header.

## Driving it with Playwright

Preconditions:

- Baseline from the README.

- **List.** Open `/connect`. The Claude card (`[data-harness="claude"]`) reads `Server key`, and each other provider reads `Not connected`.
- **Token.** In the Claude card fill `#claude-setup-token` with `sk-ant-oat01-` plus at least 20 characters and click `Save` in `form[data-credential-form="setup_token"]`. A status reads `Claude Code subscription token saved.`, and the card has `data-connected="subscription"`. A pasted `sk-ant-api…` value is refused with `That is an Anthropic API key.`
- **Save a key.** Fill the `API key` textbox in the Codex section (placeholder `Codex API key`) with a fake value, and click the `Save` button in the same form. A status reads `Codex API key saved.`, and the section reads `API key · key ending <last 4> Connected`.
- **Form.** Open `/`. The `Harness` combobox lists `Codex` without `(not connected)`, and it is enabled.
- **Proof.** `db.sh sql "select provider, method from connections"` lists the provider. The page source and `browser.log` never contain the key you typed.

## Gotchas

- Three sections each have a textbox named `API key` and a button named `Save`. Scope each locator to its section, for example by the placeholder `Codex API key`.
- A job on a fake-key harness still runs the Claude fixture locally, because `local.ts` always starts `FAKE_ACP_AGENT` with the default recording.
