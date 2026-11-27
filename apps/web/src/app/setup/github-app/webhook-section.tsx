import { LocalTime } from "../../../components/local-time";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import type { RecentDelivery } from "@factory/db";
import { missingEvents, noHookStep, REQUIRED_APP_CONFIG, webhookUrl } from "@factory/github";
import { randomUUID } from "node:crypto";
import type { HookState } from "../../../github/hook-state";
import { configureWebhook } from "./actions";

export interface WebhookView {
  origin: string;
  slug: string;
  secretStored: boolean;
  events: readonly string[] | null;
  hook: HookState;
  deliveries: readonly RecentDelivery[];
}

export function WebhookSection({ origin, slug, secretStored, events, hook, deliveries }: WebhookView) {
  const url = webhookUrl(origin);
  const missing = events ? missingEvents(events) : null;
  const settings = `https://github.com/settings/apps/${encodeURIComponent(slug)}`;
  return (
    <section className="flex flex-col gap-3" data-webhook={secretStored ? "configured" : "unconfigured"}>
      <h2 className="text-lg font-semibold">Webhook</h2>
      <p className="text-sm text-muted-foreground">
        The factory polls GitHub whether or not the webhook is on. A delivery only tells it to read sooner, so a card moves within seconds of a check completing.
      </p>
      <p className="flex flex-wrap items-center gap-2 text-sm" data-secret={secretStored ? "present" : "missing"}>
        Secret: {secretStored ? <Badge variant="secondary">stored, hidden</Badge> : <Badge variant="outline">none</Badge>}
        <span className="break-all text-muted-foreground">URL: {url}</span>
      </p>
      {hook.kind === "missing" && (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm" data-hook="missing" role="status">
          {noHookStep(slug, origin)}
        </p>
      )}
      {hook.kind === "elsewhere" && (
        <p className="text-sm" data-hook="elsewhere">
          GitHub sends this App's deliveries to <span className="break-all">{hook.url || "no URL"}</span>. Press Configure webhook to point it here.
        </p>
      )}
      {hook.kind === "unknown" && (
        <p className="text-sm text-muted-foreground" data-hook="unknown">
          Could not read the App's webhook from GitHub: {hook.error}
        </p>
      )}
      <form action={configureWebhook}>
        <input type="hidden" name="requestId" value={randomUUID()} />
        <Button type="submit">{secretStored ? "Rotate the webhook secret" : "Configure webhook"}</Button>
      </form>
      <p className="text-xs text-muted-foreground">
        This starts a Workflow task that seals a new secret and points the App's webhook at the URL above. GitHub then signs every delivery with it.
      </p>
      <h3 className="font-medium">Remaining step on GitHub</h3>
      <ul className="flex flex-col gap-1 text-sm">
        <li data-step="active">
          Tick <strong>Active</strong> under Webhook in the <a className="underline underline-offset-4" href={settings}>App's settings</a>. No API can set it.
        </li>
        {REQUIRED_APP_CONFIG.events.map((event) => {
          const state = missing === null ? "unknown" : missing.includes(event) ? "missing" : "present";
          return (
            <li key={event} data-event={event} data-state={state}>
              {state === "present" ? "Subscribed" : state === "missing" ? "Subscribe" : "Could not read"}: <code className="font-mono text-xs">{event}</code>
            </li>
          );
        })}
      </ul>
      {missing && missing.length > 0 && (
        <p className="text-sm">
          Subscribe {missing.length === 1 ? "it" : "them"} under <a className="underline underline-offset-4" href={`${settings}/permissions`}>Permissions & events</a>, then save.
        </p>
      )}
      <Deliveries deliveries={deliveries} />
    </section>
  );
}

function Deliveries({ deliveries }: { deliveries: readonly RecentDelivery[] }) {
  if (deliveries.length === 0) return <p className="text-sm text-muted-foreground">No signed delivery has arrived yet.</p>;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">Last {deliveries.length} deliveries</h3>
      <ol className="flex flex-col divide-y rounded-lg ring-1 ring-foreground/10" data-deliveries={deliveries.length}>
        {deliveries.map((d) => (
          <li key={d.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm" data-delivery={d.id} data-status="202" data-ms={d.ms ?? ""}>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <code className="font-mono text-xs">{d.event}</code>
              <span className="text-muted-foreground">
                202 in {d.ms === null ? "?" : `${d.ms} ms`}, {d.verdict}
              </span>
            </span>
            <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
              <code className="break-all font-mono">{d.id}</code>
              <LocalTime iso={d.at.toISOString()} />
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
