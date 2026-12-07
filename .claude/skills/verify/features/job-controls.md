# Job controls

On a job page a person can stop the job, interrupt or steer the running turn, take the job over and hand it back, and read the sandbox through the Diff, Files and Command tabs. Every press is recorded as an intent, and the activity log shows who did it.

## Sub-features

- `ctl-stop` asks for confirmation, records the stop, shows `Stopping. The turn ends, then the job fails and its sandbox is released.`, and later fails the job. Locally only the request and the `Stopping` state are verifiable.
- `ctl-interrupt` ends the current turn. Render only.
- `ctl-steer` sends text to the running turn. Render only.
- `ctl-takeover` makes the person the job's driver, and `ctl-handback` returns the job to the factory. Render only.
- `ctl-diff`, `ctl-files` read the attempt's sandbox through the Lens. Render only.
- `ctl-command` runs one command in the sandbox and streams its output. Render only.

## How to get to it (user POV)

- Open a job page, then use the `Controls` region (`Steer the agent` form, `Interrupt`, `Stop job`) and the `Driver` region (`Take over`).
- Choose the `Diff`, `Files` or `Command` tab in the job page's tab list.

## Driving it with Playwright

Preconditions:

- A job filed by the new-job recipe. For a press during a turn, start the run with `FACTORY_LOCAL_AGENT_DELAY_MS=2000` so the turn lasts minutes.

- **Stop.** Click `getByRole("button", { name: "Stop job" })`. The `alertdialog` named `Stop this job?` opens with `Keep running` and `Stop job`. Click `Stop job` inside the dialog. The page shows the `Stopping.` paragraph, and `Take over` is disabled with `The job is being stopped.`
- **Stop proof.** `db.sh sql "select type, payload from events where type = 'control.requested'"` shows `kind: stop` with `by: user:<id>`. The Activity page lists `octocat stopped <title>`.
- **Local limit.** `logs/workflows.log` shows `Task Not found: local/advanceJob`, and the job never reaches `failed`. Report the rest of the stop path as not verified locally.

## Gotchas

- The confirm dialog makes `main` inert. Capture `body`, not `main`, while it is open.
- Steer is disabled until its textbox has text.
- The Diff and Files tabs call the Lens with a Render API key. Locally they fail, and that failure is not a bug in the change under test.
