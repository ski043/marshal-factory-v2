import type { HarnessSpec, ProviderId } from "@factory/core";
import type { ConnectionInfo } from "@factory/db";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiKeyForm } from "./api-key-form";
import { DisconnectButton } from "./disconnect-button";

const SIGN_IN: Record<ProviderId, string> = { codex: "Sign in with ChatGPT", cursor: "Sign in with Cursor", grok: "Sign in with Grok" };

const METHOD_LABEL = { api_key: "API key", subscription: "Subscription" } as const;

export function ServerKeyCard({ spec }: { spec: HarnessSpec }) {
  return (
    <Card data-harness={spec.id}>
      <CardHeader>
        <CardTitle>{spec.label}</CardTitle>
        <CardDescription>Server key</CardDescription>
        <CardAction>
          <Badge variant="secondary">Ready</Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="text-muted-foreground">
        The factory&apos;s server key reaches Claude through the model proxy, which meters every call and enforces the spend cap. There is nothing to connect.
      </CardContent>
    </Card>
  );
}

export function ProviderCard({ spec, provider, connection }: { spec: HarnessSpec; provider: ProviderId; connection: ConnectionInfo | null }) {
  return (
    <Card data-harness={provider} data-connected={connection ? connection.method : "none"}>
      <CardHeader>
        <CardTitle>{spec.label}</CardTitle>
        <CardDescription>{connection ? `${METHOD_LABEL[connection.method]} · ${connection.hint}` : "Not connected"}</CardDescription>
        <CardAction>{connection ? <Badge>Connected</Badge> : <Badge variant="outline">Not connected</Badge>}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ApiKeyForm provider={provider} label={spec.label} replacing={connection !== null} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button variant="outline" size="sm" disabled>
            {SIGN_IN[provider]}
          </Button>
          <span className="text-xs text-muted-foreground">Available in the next update.</span>
        </div>
      </CardContent>
      {connection ? (
        <CardFooter className="justify-end border-t py-3">
          <DisconnectButton provider={provider} label={spec.label} />
        </CardFooter>
      ) : null}
    </Card>
  );
}
