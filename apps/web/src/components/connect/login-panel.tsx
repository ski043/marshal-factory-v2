"use client";

import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cancelSignIn } from "../../app/(dashboard)/connect/actions";

export interface OpenLogin {
  id: string;
  url: string | null;
  userCode: string | null;
  expiresAt: string | null;
}

const POLL_MS = 2_000;

function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

const countdown = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="flex items-center gap-2">
      <code className="rounded-md border bg-muted px-2.5 py-1 font-mono text-base tracking-widest select-all" data-testid="login-code">
        {code}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label="Copy the code"
        onClick={() => {
          void navigator.clipboard.writeText(code).then(() => setCopied(true));
        }}
      >
        {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

export function LoginPoller({ open }: { open: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => router.refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [router, open]);
  return null;
}

export function LoginPanel({ login, providerLabel, note }: { login: OpenLogin; providerLabel: string; note: string | null }) {
  const now = useNow(1_000);

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-3" data-login-state={login.url ? "waiting" : "starting"}>
      {login.url ? (
        <>
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">{login.userCode ? `Open the link and enter the code to sign in to ${providerLabel}.` : `Open the link to sign in to ${providerLabel}.`}</span>
            <a href={login.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm break-all text-primary underline underline-offset-4">
              {login.userCode ? login.url : "Open the sign-in page"}
              <ExternalLinkIcon className="size-3.5 shrink-0" />
            </a>
          </div>
          {login.userCode ? <CopyCode code={login.userCode} /> : null}
          {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
        </>
      ) : (
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          Starting a sign-in sandbox…
        </span>
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground tabular-nums">
          {login.expiresAt ? `Expires in ${countdown(new Date(login.expiresAt).getTime() - now)}` : "Waiting for the link"}
        </span>
        <form action={cancelSignIn}>
          <input type="hidden" name="login" value={login.id} />
          <Button type="submit" variant="outline" size="sm">
            Cancel
          </Button>
        </form>
      </div>
    </div>
  );
}
