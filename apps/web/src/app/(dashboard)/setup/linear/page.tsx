import { listRepos, recentDeliveries, sourceConfig } from "@factory/db";
import { LinearCheckAgain, LinearForm } from "@/components/setup/linear-form";
import { Badge } from "@/components/ui/badge";
import { authConfig } from "../../../../auth";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";

export const dynamic = "force-dynamic";

const STATE = {
  connecting: { label: "Checking", variant: "outline" },
  connected: { label: "Connected", variant: "default" },
  failed: { label: "Failed", variant: "destructive" },
} as const;

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export default async function LinearSetup() {
  await requireCan("change_settings");
  const [info, repos, deliveries] = await Promise.all([sourceConfig(db().db, "linear"), listRepos(db().db), recentDeliveries(db().db, "linear", 10)]);
  const base = authConfig(process.env).baseURL;
  const state = info ? STATE[info.state] : null;
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight">Linear</h1>
          {state ? (
            <Badge variant={state.variant} data-linear-state={info?.state}>
              {state.label}
            </Badge>
          ) : (
            <Badge variant="outline" data-linear-state="none">
              Not connected
            </Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          Add the <code>factory</code> label to an unstarted Linear issue to file it as a job. The factory comments on the issue, moves it through the team's states as the job goes, and reads answers from comments. Remove the label or cancel
          the issue to stop the job.
        </p>
      </header>
      {info?.state === "connected" && info.config.organizationName ? (
        <p className="text-sm" data-linear-organization>
          Connected to the {info.config.organizationName} workspace. Its webhook sends issue and comment changes from every public team to {info.config.webhookUrl ?? "the factory"}.
        </p>
      ) : null}
      {info?.state === "connected" && info.detail ? (
        <p role="alert" className="text-sm text-destructive" data-linear-warning>
          {sentence(info.detail)}
        </p>
      ) : null}
      {info?.state === "failed" ? (
        <p role="alert" className="text-sm text-destructive" data-linear-failure>
          {sentence(info.detail ?? "The last check failed")} Paste a working key and save, or fix it in Linear and check again.
        </p>
      ) : null}
      {info?.state === "connecting" ? (
        <p className="text-sm text-muted-foreground" data-linear-checking>
          The factory is checking the key with Linear. If this does not change within a few minutes, check again.
        </p>
      ) : null}
      {info && info.state !== "connected" ? <LinearCheckAgain /> : null}
      <LinearForm saved={info !== null} repos={repos.filter((r) => r.enabled).map((r) => r.fullName)} defaultRepo={info?.config.defaultRepo ?? null} oauthClientId={info?.config.oauthClientId ?? null} />
      <section className="flex flex-col gap-2 text-sm">
        <h2 className="font-medium">Linking accounts</h2>
        <p className="text-muted-foreground">
          To let members link their Linear account, create an OAuth application in Linear's API settings with the callback URL <code>{new URL("/account/link/linear/callback", base).toString()}</code>, then paste its client id and secret above.
        </p>
      </section>
      <section className="flex flex-col gap-2 text-sm">
        <h2 className="font-medium">Recent deliveries</h2>
        {deliveries.length === 0 ? (
          <p className="text-muted-foreground">No deliveries yet.</p>
        ) : (
          <ul aria-label="Recent Linear deliveries" className="flex flex-col divide-y rounded-lg ring-1 ring-foreground/10">
            {deliveries.map((d) => (
              <li key={d.id} className="flex justify-between gap-3 px-3 py-2">
                <span className="font-mono text-xs">{d.event}</span>
                <span className="truncate text-muted-foreground">{d.verdict}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
