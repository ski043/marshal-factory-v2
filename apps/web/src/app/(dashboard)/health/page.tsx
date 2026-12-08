import { can, type FailureStreak, HARNESSES, type HealthLevel, type HealthReadings, type HealthSection, healthOf, type HookReading, type SectionHealth, type Source, type SweepGroup, type TickStep, worstLevel } from "@factory/core";
import Link from "next/link";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { healthReadings } from "../../../health-readings";
import { requirePrincipal } from "../../../principal";

export const dynamic = "force-dynamic";

const LEVEL: Record<HealthLevel, { label: string; variant: "secondary" | "outline" | "destructive" }> = {
  ok: { label: "OK", variant: "secondary" },
  warn: { label: "Warning", variant: "outline" },
  error: { label: "Problem", variant: "destructive" },
};

const SOURCE_LABEL: Record<Source, string> = { dashboard: "Dashboard", github: "GitHub", linear: "Linear", slack: "Slack" };

const HOOK: Record<Exclude<HookReading, "not_asked">, string> = {
  no_app: "No GitHub App is set up.",
  here: "The GitHub App sends its webhooks to this factory.",
  elsewhere: "The GitHub App sends its webhooks to another URL.",
  missing: "The GitHub App has no webhook.",
  unknown: "GitHub did not answer, so the webhook state is unknown.",
};

const METHOD = { api_key: "API key", subscription: "Subscription" } as const;

function ago(at: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`;
}

function When({ at, now }: { at: Date; now: Date }) {
  return (
    <time dateTime={at.toISOString()} title={at.toISOString()}>
      {ago(at, now)}
    </time>
  );
}

function Section({ id, title, description, health, fix, children }: { id: HealthSection; title: string; description: string; health: SectionHealth; fix: ReactNode; children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} data-section={id} data-level={health.level}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
        <CardAction>
          <Badge variant={LEVEL[health.level].variant}>{LEVEL[health.level].label}</Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {health.reasons.length > 0 ? (
          <ul className="flex flex-col gap-1" data-reasons>
            {health.reasons.map((reason) => (
              <li key={reason} className={health.level === "error" ? "text-destructive" : undefined}>
                {reason}
              </li>
            ))}
          </ul>
        ) : null}
        {children}
        {fix}
      </CardContent>
    </Card>
  );
}

const Rows = ({ children }: { children: ReactNode }) => <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted-foreground [&_dd]:text-foreground">{children}</dl>;

const FixLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <Link href={href} className="w-fit underline underline-offset-4" data-fix={href}>
    {children}
  </Link>
);

function Sources({ r, now }: { r: HealthReadings; now: Date }) {
  return (
    <>
      <ul className="flex flex-col divide-y rounded-lg ring-1 ring-foreground/10">
        {r.sources.map((source) => (
          <li key={source.source} data-source={source.source} className="flex flex-col gap-0.5 px-3 py-2">
            <span className="font-medium">{SOURCE_LABEL[source.source]}</span>
            {source.last ? (
              <span className="text-muted-foreground">
                Last delivery <When at={source.last.at} now={now} />: {source.last.event}, {source.last.verdict}. {source.lastDay} in the last 24 hours.
              </span>
            ) : (
              <span className="text-muted-foreground">No delivery recorded yet.</span>
            )}
          </li>
        ))}
      </ul>
      {r.hook === "not_asked" ? null : <p data-hook={r.hook}>{HOOK[r.hook]}</p>}
    </>
  );
}

function Connections({ r, now }: { r: HealthReadings; now: Date }) {
  return (
    <Rows>
      <dt>Claude Code</dt>
      <dd data-server-key={r.serverKey}>{r.serverKey ? "Server key set" : "No server key"}</dd>
      {r.connections.map((c) => (
        <div key={c.provider} className="contents" data-provider={c.provider}>
          <dt>{HARNESSES[c.provider].label}</dt>
          <dd>
            {METHOD[c.method]}, saved <When at={c.updatedAt} now={now} />
            {c.login ? `, newest sign-in ${c.login}` : ""}
          </dd>
        </div>
      ))}
    </Rows>
  );
}

function groupLine(group: SweepGroup): string {
  if (group.state === "not_listed") return "Not found in the Render workspace";
  if (group.state === "list_failed") return "Unknown, Render's group list could not be read";
  if (group.state === "invalid_id") return "Unknown, RENDER_SANDBOX_GROUP_ID is not a group id";
  if (group.limit === "none") return `${group.inGroup} live. Render reported no limit for the group.`;
  if (group.limit === "unreadable") return `${group.inGroup} live. Render's limit for the group could not be read.`;
  return `${group.inGroup} of ${group.limit} live`;
}

function Sandboxes({ r, now }: { r: HealthReadings; now: Date }) {
  if (!r.sweep) return <p className="text-muted-foreground">Reconcile records the count every 10 minutes.</p>;
  const { listed, group } = r.sweep.reading;
  return (
    <Rows>
      <dt>Factory group</dt>
      <dd data-group={group.state} {...(group.state === "counted" ? { "data-in-group": group.inGroup, "data-limit": group.limit } : {})}>
        {groupLine(group)}
      </dd>
      <dt>Workspace</dt>
      <dd>{listed} live</dd>
      <dt>Counted</dt>
      <dd>
        <When at={r.sweep.at} now={now} />
      </dd>
    </Rows>
  );
}

const failureText = ({ kind, message }: FailureStreak, owner: boolean) => (owner && message ? `${kind}: ${message}` : kind);

function stepLine(step: TickStep, owner: boolean): string {
  if (step.state === "ran") return "ran";
  if (step.state === "failed") return `failed, ${failureText(step.failure, owner)}`;
  return step.failure ? `not this minute, last run failed, ${failureText(step.failure, owner)}` : "not this minute";
}

function Reconcile({ r, now, owner }: { r: HealthReadings; now: Date; owner: boolean }) {
  const swept = r.sweep ? Object.entries(r.sweep.reading.swept).map(([reason, n]) => `${n} ${reason.replaceAll("_", " ")}`) : [];
  return (
    <Rows>
      <dt>Last tick</dt>
      <dd data-tick={r.tick?.at.toISOString() ?? "never"}>{r.tick ? <When at={r.tick.at} now={now} /> : "never"}</dd>
      {r.tick?.steps.map((step) => (
        <div key={step.name} className="contents" data-step={step.name} data-state={step.state}>
          <dt className="pl-3">{step.name}</dt>
          <dd>{stepLine(step, owner)}</dd>
        </div>
      ))}
      <dt>Last sweep</dt>
      <dd data-sweep={r.sweep?.at.toISOString() ?? "never"}>
        {r.sweep ? (
          <>
            <When at={r.sweep.at} now={now} />, {swept.length > 0 ? `terminated ${swept.join(", ")}` : "terminated nothing"}
          </>
        ) : (
          "never"
        )}
      </dd>
    </Rows>
  );
}

const BASE = { ready: "Ready", building: "Building", not_started: "Not built yet", failed: "Last build failed", exhausted: "Three builds failed in a row" } as const;

function Snapshots({ r }: { r: HealthReadings }) {
  return (
    <Rows>
      <dt>Base</dt>
      <dd data-base={r.base}>{BASE[r.base]}</dd>
      {r.warm.map((w) => (
        <div key={w.repo} className="contents" data-warm={w.repo}>
          <dt>{w.repo}</dt>
          <dd>{w.ready ? (w.newest === "ready" ? "Ready" : `Ready, newest build ${w.newest}`) : `No ready snapshot, newest build ${w.newest}`}</dd>
        </div>
      ))}
    </Rows>
  );
}

export default async function HealthPage() {
  const me = await requirePrincipal();
  const owner = can(me.role, "change_settings");
  const now = new Date();
  const r = await healthReadings(now, { askGitHub: owner });
  const health = healthOf(r, now);
  const overall = worstLevel(Object.values(health).map((section) => section.level));
  const fix = (href: string, label: string) => (owner ? <FixLink href={href}>{label}</FixLink> : null);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Health</h1>
        <p className="text-sm text-muted-foreground" data-overall={overall}>
          {overall === "ok" ? "Everything the factory needs is working." : "Some parts need attention. Each section says why."}
        </p>
      </header>
      <Section id="sources" title="Sources" description="Where jobs come from, and the last delivery each one sent." health={health.sources} fix={fix("/setup/github-app", "Open the GitHub App setup")}>
        <Sources r={r} now={now} />
      </Section>
      <Section id="connections" title="Provider connections" description="The harnesses a job can run on." health={health.connections} fix={fix("/connect", "Open Connect")}>
        <Connections r={r} now={now} />
      </Section>
      <Section id="sandboxes" title="Sandboxes" description="Live Render sandboxes, from the last sweep." health={health.sandboxes} fix={null}>
        <Sandboxes r={r} now={now} />
      </Section>
      <Section id="reconcile" title="Reconcile" description="The once-a-minute task that kicks due jobs, builds snapshots and sweeps sandboxes." health={health.reconcile} fix={null}>
        <Reconcile r={r} now={now} owner={owner} />
      </Section>
      <Section id="snapshots" title="Snapshots" description="The base image every sandbox starts from, and each repo's warm snapshot." health={health.snapshots} fix={fix("/repos", "Open Repositories")}>
        <Snapshots r={r} />
      </Section>
    </main>
  );
}
