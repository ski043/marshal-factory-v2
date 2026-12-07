# Job controls

On a job page a person can stop the job, interrupt or steer the running turn, take the job over and hand it back, run a command in the sandbox, and read the sandbox through the Diff and Files tabs. Every press is recorded as an intent, and the activity log shows who did it.

## Sub-features

- `ctl-stop` asks for confirmation, records the stop, fails the job with `Stopped.`, and offers `Retry job`. Local.
- `ctl-interrupt` ends the running turn as `interrupted`. Local.
- `ctl-steer` sends text to the running turn. Local up to delivery: the driver receives it, and the recorded agent does not apply it.
- `ctl-takeover` makes the person the job's driver, and `ctl-handback` returns the job to the factory. Local.
- `ctl-command` runs one command in the attempt's checkout and streams its output. Local.
- `ctl-retry` starts attempt 2 on a fresh branch. Local up to the request: the reactor waits for attempt 1's PR request to settle first.
- `ctl-diff`, `ctl-files` read the attempt's sandbox through the Lens. Render only.

## How to get to it (user POV)

- Open a job page, then use the `Controls` region (`Steer the agent` form, `Interrupt`, `Stop job`) and the `Driver` region (`Take over`, `Hand back`).
- Choose the `Command`, `Diff` or `Files` tab in the job page's tab list.
- Use `Retry job` on a failed job's page or its Inbox item.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/takeover.ts` runs take over, command, hand back, interrupt and stop in order.
- For a press during a turn, start the run with `FACTORY_LOCAL_AGENT_DELAY_MS=1500`, so a turn lasts about two minutes.

- **Take over.** Click `Take over` in `getByRole("region", { name: "Driver" })`. The region reads `Taken over by you. The factory starts nothing on its own.` and offers `Hand back`. `db.sh rows "select driver from jobs where id = '<id>'"` prints `user:<id>`.
- **Command.** Choose the `Command` tab. Fill the textbox in `getByRole("tabpanel", { name: "Command" })` and click `Run`. The list `Commands of this attempt` gains an item with the command as `code`, `Exit 0`, and the output under `Sandbox output, untrusted`. The events `command.requested`, `command.started`, `command.output` and `command.ended` (`outcome: ok`) are stored.
- **Hand back.** Click `Hand back`. An `alertdialog` named `Hand the job back to the factory?` explains what happens next. Click its `Hand back`. The Driver region offers `Take over` again.
- **Steer.** During a turn, fill the textbox of `getByRole("form", { name: "Steer the agent" })` and click `Steer`. The timeline shows `octocat sent a message` with `Recorded`. `control.delivered` and `control.received` are stored for its control id.
- **Interrupt.** During a turn, click `Interrupt` in the `Controls` region. No dialog opens. The timeline shows `octocat interrupted the turn`, then `Turn <n> ended: interrupted`.
- **Stop.** Click `Stop job`, then `Stop job` inside the `alertdialog` named `Stop this job?`. The stage becomes `failed`, the page offers the `Retry job` region, and the Inbox lists `Failed` with `Stopped.`
- **Proof.** The Activity page lists `octocat stopped`, `interrupted`, `answered`, `handed back`, `ran a command` and `took over` for the job. `db.sh cursors <id>` prints nothing.

## Gotchas

- A dialog makes `main` inert. Capture `body`, not `main`, while one is open.
- Steer is disabled until its textbox has text.
- While a question is open, the hand back dialog takes no note. The answer starts the next turn.
- A steer the agent has not applied is superseded by a later interrupt (`steer_unapplied`). That is expected with the recorded agent.
- The Diff and Files tabs show `The server answered 500.` locally, because the Lens calls Render. That failure is not a bug in the change under test.
