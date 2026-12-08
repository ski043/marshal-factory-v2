import type { ConnectedSource } from "@factory/core";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { LinkOutcome } from "../../../identity-links/link-flow";
import type { LinkRow } from "../../../identity-links/link-rows";
import { disconnectIdentity, startLinking } from "./actions";

const LABELS: Record<ConnectedSource, string> = { linear: "Linear", slack: "Slack" };

const NOTICES: Record<LinkOutcome, (label: string) => string> = {
  linked: (label) => `Your ${label} account is linked.`,
  relinked: (label) => `Your ${label} account is linked again.`,
  moved: (label) => `Your ${label} account is linked. It was linked to another factory user, who no longer acts as it.`,
  wrong_workspace: (label) => `That ${label} account is in another workspace than the one this factory is connected to. Sign in to the connected workspace and try again.`,
  bad_state: (label) => `The ${label} link expired or was started in another browser session. Start it again from here.`,
  not_connected: (label) => `${label} is not connected to this factory. Ask the owner to connect it.`,
  exchange_failed: (label) => `${label} did not confirm your account. Try again.`,
};

export const noticeOf = (outcome: LinkOutcome, provider: ConnectedSource): string => NOTICES[outcome](LABELS[provider]);

function statusOf({ provider, connection, link }: LinkRow): string {
  const label = LABELS[provider];
  if (connection === "unavailable") return `The ${label} connection could not be read. Try again later.`;
  if (link) return link.inConnectedWorkspace ? `Linked as ${link.displayName}` : "Linked to another workspace";
  return connection === "linkable" ? "Not linked" : `Ask the owner to connect ${label}.`;
}

function ProviderForm({ action, provider, label, children }: { action: (form: FormData) => Promise<void>; provider: ConnectedSource; label: string; children: string }) {
  return (
    <form action={action}>
      <input type="hidden" name="provider" value={provider} />
      <Button type="submit" variant="outline" size="sm" aria-label={label}>
        {children}
      </Button>
    </form>
  );
}

export function LinkedAccounts({ rows, notice }: { rows: LinkRow[]; notice: string | null }) {
  return (
    <Card id="linked-accounts">
      <CardHeader>
        <CardTitle>Linked accounts</CardTitle>
        <CardDescription>A linked account acts as you when you file, answer or act from that tool. It never signs you in to the factory.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {notice && (
          <p role="status" className="rounded-lg bg-muted px-3 py-2 text-sm">
            {notice}
          </p>
        )}
        <ul aria-label="Linked accounts" className="flex flex-col divide-y rounded-lg border">
          {rows.map((row) => {
            const label = LABELS[row.provider];
            const offerLink = row.connection === "linkable" && !row.link?.inConnectedWorkspace;
            return (
              <li key={row.provider} data-provider={row.provider} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">{label}</span>
                  <span className="truncate text-xs text-muted-foreground">{statusOf(row)}</span>
                </div>
                <div className="flex gap-2">
                  {offerLink && (
                    <ProviderForm action={startLinking} provider={row.provider} label={`${row.link ? "Reconnect" : "Connect"} ${label}`}>
                      {row.link ? "Reconnect" : `Connect ${label}`}
                    </ProviderForm>
                  )}
                  {row.link && (
                    <ProviderForm action={disconnectIdentity} provider={row.provider} label={`Disconnect ${label}`}>
                      Disconnect
                    </ProviderForm>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
