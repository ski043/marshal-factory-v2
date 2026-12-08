import type { ConnectedSource } from "@factory/core";
import type { IdentityLink } from "@factory/db";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { disconnectIdentity } from "./actions";
import { linkPath, type LinkOutcome } from "../../../identity-links/link-flow";

export interface LinkRow {
  provider: ConnectedSource;
  label: string;
  link: IdentityLink | null;
  linkable: boolean;
}

const NOTICES: Record<LinkOutcome, (label: string) => string> = {
  linked: (label) => `Your ${label} account is linked.`,
  relinked: (label) => `Your ${label} account is linked again.`,
  moved: (label) => `Your ${label} account is linked. It was linked to another factory user, who no longer acts as it.`,
  wrong_workspace: (label) => `That ${label} account is in another workspace than the one this factory is connected to. Sign in to the connected workspace and try again.`,
  bad_state: (label) => `The ${label} link expired or was started in another browser session. Start it again from here.`,
  not_connected: (label) => `${label} is not connected to this factory. Ask the owner to connect it.`,
  exchange_failed: (label) => `${label} did not confirm your account. Try again.`,
};

export const noticeOf = (outcome: LinkOutcome, label: string): string => NOTICES[outcome](label);

export function LinkedAccounts({ rows, notice }: { rows: LinkRow[]; notice: string | null }) {
  return (
    <Card>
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
          {rows.map((row) => (
            <li key={row.provider} data-provider={row.provider} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 flex-col">
                <span className="text-sm font-medium">{row.label}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {row.link ? `Linked as ${row.link.displayName}` : row.linkable ? "Not linked" : `Ask the owner to connect ${row.label}.`}
                </span>
              </div>
              {row.link ? (
                <form action={disconnectIdentity}>
                  <input type="hidden" name="provider" value={row.provider} />
                  <Button type="submit" variant="outline" size="sm" aria-label={`Disconnect ${row.label}`}>
                    Disconnect
                  </Button>
                </form>
              ) : row.linkable ? (
                // A plain link, not next/link: prefetching the start route would issue a state for nothing.
                <a href={linkPath(row.provider)} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  Connect {row.label}
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
