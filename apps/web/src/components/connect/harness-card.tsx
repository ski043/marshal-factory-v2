import { type HarnessSpec, isLiveLogin, isOpenLoginState, loginDeadline, loginStateAt, type ProviderId } from "@factory/core";
import type { ConnectionInfo, LoginRow } from "@factory/db";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiKeyForm } from "./api-key-form";
import { startLogin } from "../../app/(dashboard)/connect/actions";
import { DisconnectButton } from "./disconnect-button";
import { LoginPanel } from "./login-panel";

const SIGN_IN: Record<ProviderId, string> = { codex: "Sign in with ChatGPT", cursor: "Sign in with Cursor", grok: "Sign in with Grok" };

const SIGN_IN_NOTE: Partial<Record<ProviderId, string>> = { codex: "Device code sign-in must be turned on in ChatGPT under Settings, Security." };

const ENDED_SHOWN_MS = 15 * 60_000;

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

function SignIn({ provider, label, login, now }: { provider: ProviderId; label: string; login: LoginRow | null; now: Date }) {
  const note = SIGN_IN_NOTE[provider] ?? null;
  if (login && isLiveLogin(login, now)) {
    return <LoginPanel login={{ id: login.id, url: login.url, userCode: login.userCode, expiresAt: login.expiresAt?.toISOString() ?? null }} providerLabel={label} note={note} />;
  }
  const state = login ? loginStateAt(login, now) : null;
  const endedAt = login ? (isOpenLoginState(login.state) ? loginDeadline(login) : login.updatedAt) : null;
  const ended = login && endedAt && (state === "failed" || state === "expired") && now.getTime() - endedAt.getTime() < ENDED_SHOWN_MS ? { state, error: login.error } : null;
  return (
    <form action={startLogin} className="flex flex-col gap-1.5">
      <input type="hidden" name="provider" value={provider} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button type="submit" variant="outline" size="sm">
          {SIGN_IN[provider]}
        </Button>
        {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
      </div>
      {ended ? (
        <p role="status" className="text-xs text-destructive">
          {ended.state === "expired" ? "The last sign-in expired." : "The last sign-in failed."} {ended.error}
        </p>
      ) : null}
    </form>
  );
}

export function ProviderCard({ spec, provider, connection, login, now }: { spec: HarnessSpec; provider: ProviderId; connection: ConnectionInfo | null; login: LoginRow | null; now: Date }) {
  return (
    <Card data-harness={provider} data-connected={connection ? connection.method : "none"}>
      <CardHeader>
        <CardTitle>{spec.label}</CardTitle>
        <CardDescription>{connection ? `${METHOD_LABEL[connection.method]} · ${connection.hint}` : "Not connected"}</CardDescription>
        <CardAction>{connection ? <Badge>Connected</Badge> : <Badge variant="outline">Not connected</Badge>}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ApiKeyForm provider={provider} label={spec.label} replacing={connection !== null} />
        <SignIn provider={provider} label={spec.label} login={login} now={now} />
      </CardContent>
      {connection ? (
        <CardFooter className="justify-end border-t py-3">
          <DisconnectButton provider={provider} label={spec.label} />
        </CardFooter>
      ) : null}
    </Card>
  );
}
