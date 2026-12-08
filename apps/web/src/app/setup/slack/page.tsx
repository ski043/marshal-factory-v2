import { SLACK_SYNC } from "@factory/core";
import { type SlackDeliveryHealth, type SlackDestination, slackDeliveryHealth, slackDestination, sourceConfig, type SourceConnectionInfo } from "@factory/db";
import { SLACK_PATHS, slackManifest } from "@factory/sources";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { authConfig } from "../../../auth";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
import { changeSlackDestination, saveSlack } from "./actions";

export const dynamic = "force-dynamic";

const RESULTS: Record<string, string> = {
  connecting: "Saved. The factory is asking Slack which workspace the token belongs to. Reload in a few seconds.",
  not_started: "Saved, but the check could not reach Render. Save again in a minute.",
  destination_saved: "Notifications go to the new destination from the next one on.",
  not_saved: "Connect Slack first, then pick where notifications go.",
  bad_token: "The bot token must be the Bot User OAuth Token, which starts with xoxb-. Nothing was saved.",
  bad_signing_secret: "The signing secret is 32 hex characters, under Basic Information > App Credentials. Nothing was saved.",
  bad_client_id: "The client id looks like 1234567890.1234567890, under Basic Information > App Credentials. Nothing was saved.",
  bad_client_secret: "The client secret is 32 hex characters, under Basic Information > App Credentials. Nothing was saved.",
  bad_channel: "A channel id starts with C or G, as in C0123ABCDEF. Copy it from the channel's details in Slack. Nothing was saved.",
};

type Connection = SourceConnectionInfo<"slack">;

const STATE: Record<Connection["state"], { label: string; variant: "default" | "outline" | "destructive" }> = {
  connecting: { label: "Checking", variant: "outline" },
  connected: { label: "Connected", variant: "default" },
  failed: { label: "Failed", variant: "destructive" },
};

export default async function SlackSetup({ searchParams }: { searchParams: Promise<{ result?: string | string[] }> }) {
  await requireCan("change_settings");
  const { result } = await searchParams;
  const notice = typeof result === "string" ? RESULTS[result] : undefined;
  const database = db().db;
  const connection = await sourceConfig(database, "slack");
  const [destination, health] = connection?.state === "connected" ? await Promise.all([slackDestination(database, connection.config), slackDeliveryHealth(database)]) : [null, null];
  const base = authConfig(process.env).baseURL;
  const manifest = JSON.stringify(slackManifest(base), null, 2);
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 text-sm">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Slack</h1>
        <p className="text-muted-foreground">
          File jobs with <code>/factory</code> or a message&apos;s <em>Send to factory</em>, and get questions, reviews and failures as messages you can act on.
        </p>
      </header>
      {notice && (
        <p role="status" className="rounded-lg bg-muted px-3 py-2">
          {notice}
        </p>
      )}
      {connection && <Status connection={connection} destination={destination} health={health} />}
      <Card>
        <CardHeader>
          <CardTitle>1. Create the Slack app</CardTitle>
          <CardDescription>
            On{" "}
            <a className="underline underline-offset-4" href="https://api.slack.com/apps?new_app=1">
              api.slack.com/apps
            </a>
            , choose <em>From a manifest</em>, pick the workspace and paste this. It points Slack at {new URL(SLACK_PATHS.commands, base).host}. Then click <em>Install to Workspace</em>.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <pre data-manifest className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs">
            {manifest}
          </pre>
          <a className="w-fit underline underline-offset-4" href="/setup/slack/manifest" download="factory-slack-manifest.json">
            Download the manifest
          </a>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>2. Paste the app&apos;s credentials</CardTitle>
          <CardDescription>
            The bot token is on <em>OAuth & Permissions</em>. The rest is on <em>Basic Information</em> under <em>App Credentials</em>. They are encrypted at rest, and only the workflow service reads
            the bot token. If <code>/factory</code> answers <code>dispatch_failed</code> in Slack, the signing secret is wrong: paste it again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form action={saveSlack}>
            <FieldGroup>
              <Secret name="botToken" label="Bot User OAuth Token" placeholder="xoxb-…" />
              <Secret name="signingSecret" label="Signing Secret" />
              <Field>
                <FieldLabel htmlFor="clientId">Client ID</FieldLabel>
                <Input id="clientId" name="clientId" required autoComplete="off" placeholder="1234567890.1234567890" defaultValue={connection?.config.oauthClientId ?? ""} />
              </Field>
              <Secret name="clientSecret" label="Client Secret" />
              {connection ? <KeepDestination connection={connection} /> : <Destination connection={null} />}
              <Button type="submit" className="w-fit">
                {connection ? "Save and check again" : "Connect Slack"}
              </Button>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
      {connection && (
        <Card>
          <CardHeader>
            <CardTitle>Notifications</CardTitle>
            <CardDescription>Where questions, reviews and failures go. Changing it keeps the credentials.</CardDescription>
          </CardHeader>
          <CardContent>
            <form action={changeSlackDestination}>
              <FieldGroup>
                <Destination connection={connection} />
                <Button type="submit" variant="outline" className="w-fit">
                  Save destination
                </Button>
              </FieldGroup>
            </form>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>3. Everyone links their Slack account</CardTitle>
          <CardDescription>
            Slack only acts as a factory user whose account is linked. Each owner or member opens <a className="underline underline-offset-4" href="/account#linked-accounts">Account</a> and
            clicks <em>Connect Slack</em>. Anyone else who runs <code>/factory</code> or presses a button gets a link to do that first, and nothing happens until they have.
          </CardDescription>
        </CardHeader>
      </Card>
    </main>
  );
}

function Status({ connection, destination, health }: { connection: Connection; destination: SlackDestination | null; health: SlackDeliveryHealth | null }) {
  const state = STATE[connection.state];
  const lastError = health?.lastError;
  return (
    <section data-slack-state={connection.state} className="flex flex-col gap-1 rounded-lg px-3 py-2 ring-1 ring-foreground/10">
      <div className="flex items-center gap-2">
        <Badge variant={state.variant}>{state.label}</Badge>
        <span>
          {connection.state === "connected" ? `Workspace ${connection.config.teamName || connection.config.teamId}` : "Slack"}
          {connection.config.notify.kind === "channel" ? `, notifications in channel ${connection.config.notify.id}` : ", notifications in the owner's DM"}
        </span>
      </div>
      {connection.detail && <p className="text-muted-foreground">{connection.detail}</p>}
      {destination?.kind === "blocked" && (
        <p data-slack-blocked className="text-destructive">
          Notifications are off. {destination.why}
        </p>
      )}
      {health && health.stuck > 0 && (
        <p data-slack-stuck className="text-destructive">
          {health.stuck === 1 ? "1 notification" : `${health.stuck} notifications`} stopped after {SLACK_SYNC.maxFailures} failed tries. Save and check again to retry.
        </p>
      )}
      {lastError && (
        <p data-slack-last-error className="text-muted-foreground">
          Last delivery error, {lastError.at.toISOString().slice(0, 16).replace("T", " ")} UTC: {lastError.error}
        </p>
      )}
    </section>
  );
}

function Secret({ name, label, placeholder }: { name: string; label: string; placeholder?: string }) {
  return (
    <Field>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input id={name} name={name} type="password" required autoComplete="off" placeholder={placeholder} />
    </Field>
  );
}

function KeepDestination({ connection }: { connection: Connection }) {
  const notify = connection.config.notify;
  return (
    <>
      <input type="hidden" name="notify" value={notify.kind} />
      <input type="hidden" name="channel" value={notify.kind === "channel" ? notify.id : ""} />
    </>
  );
}

function Destination({ connection }: { connection: Connection | null }) {
  const notify = connection?.config.notify ?? { kind: "owner_dm" as const };
  return (
    <>
      <Field>
        <FieldLabel htmlFor="notify">Send notifications to</FieldLabel>
        <NativeSelect id="notify" name="notify" defaultValue={notify.kind}>
          <option value="owner_dm">The owner&apos;s direct messages</option>
          <option value="channel">A channel</option>
        </NativeSelect>
        <FieldDescription>The owner&apos;s DM needs the owner&apos;s Slack account linked. A private channel needs the app invited to it.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="channel">Channel ID (for a channel)</FieldLabel>
        <Input id="channel" name="channel" autoComplete="off" placeholder="C0123ABCDEF" defaultValue={notify.kind === "channel" ? notify.id : ""} />
      </Field>
    </>
  );
}
