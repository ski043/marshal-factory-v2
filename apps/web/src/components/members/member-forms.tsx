"use client";

import type { SeatState } from "@factory/core";
import { CheckIcon, CopyIcon, UserPlusIcon } from "lucide-react";
import { useActionState, useEffect, useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { invite, type InviteState, remove, type RemoveState } from "../../app/(dashboard)/members/actions";

function useInvite() {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(async (previous: InviteState, form: FormData) => {
    const next = await invite(previous, form);
    setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  return { requestId, state, action, pending };
}

function InviteLink({ login, path, expiresAt }: { login: string; path: string; expiresAt: string }) {
  const [copied, setCopied] = useState(false);
  const link = new URL(path, window.location.origin).toString();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div role="status" className="flex flex-col gap-1.5 rounded-lg border bg-muted/30 p-3 text-left" data-invite-for={login}>
      <span className="text-sm font-medium">Send this link to {login}. It is shown only now.</span>
      <div className="flex gap-2">
        <Input readOnly value={link} aria-label={`Invite link for ${login}`} data-testid="invite-link" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <Button
          type="button"
          variant="outline"
          className="shrink-0"
          onClick={() => {
            void navigator.clipboard.writeText(link).then(() => setCopied(true));
          }}
        >
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <span className="text-xs text-muted-foreground">It admits the GitHub account {login} once, until {new Date(expiresAt).toLocaleString()}.</span>
    </div>
  );
}

export function InviteForm() {
  const id = useId();
  const { requestId, state, action, pending } = useInvite();
  return (
    <form action={action} className="flex flex-col gap-3" aria-label="Invite a member">
      <input type="hidden" name="requestId" value={requestId} />
      <Field data-invalid={state.kind === "error" ? true : undefined}>
        <FieldLabel htmlFor={id}>GitHub login</FieldLabel>
        <div className="flex gap-2">
          <Input id={id} name="login" required autoComplete="off" spellCheck={false} placeholder="hubot" aria-invalid={state.kind === "error" ? true : undefined} />
          <Button type="submit" disabled={pending} className="shrink-0">
            {pending ? <Spinner data-icon="inline-start" /> : <UserPlusIcon data-icon="inline-start" />}
            Invite
          </Button>
        </div>
        {state.kind === "error" ? <FieldError>{state.message}</FieldError> : <FieldDescription>Inviting a login that already has an open invite replaces its link.</FieldDescription>}
      </Field>
      {state.kind === "invited" ? <InviteLink login={state.login} path={state.path} expiresAt={state.expiresAt} /> : null}
    </form>
  );
}

function NewLink({ login }: { login: string }) {
  const { requestId, state, action, pending } = useInvite();
  return (
    <form action={action} className="contents">
      <input type="hidden" name="login" value={login} />
      <input type="hidden" name="requestId" value={requestId} />
      <Button type="submit" variant="outline" size="sm" disabled={pending}>
        {pending ? <Spinner data-icon="inline-start" /> : null}
        New link
      </Button>
      {state.kind === "invited" ? <InviteLink login={state.login} path={state.path} expiresAt={state.expiresAt} /> : null}
      {state.kind === "error" ? <p className="text-xs text-destructive">{state.message}</p> : null}
    </form>
  );
}

const REMOVE_COPY = {
  invited: { button: "Revoke", title: "Revoke the invite", body: "The link stops working. You can invite this login again later." },
  active: { button: "Remove", title: "Remove the member", body: "They are signed out now and cannot sign in again. Every job they drive is handed back to the agent." },
} as const;

function Remove({ login, state }: { login: string; state: keyof typeof REMOVE_COPY }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [result, action, pending] = useActionState(remove, { kind: "idle" } as RemoveState);
  const copy = REMOVE_COPY[state];
  return (
    <>
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="outline" size="sm" disabled={pending} />}>{copy.button}</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {copy.title} for {login}?
            </AlertDialogTitle>
            <AlertDialogDescription>{copy.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <form action={action}>
            <input type="hidden" name="login" value={login} />
            <input type="hidden" name="requestId" value={requestId} />
            <AlertDialogFooter>
              <AlertDialogCancel>Keep</AlertDialogCancel>
              <Button type="submit" variant="destructive">
                {copy.button}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
      {result.kind === "error" ? <p className="text-xs text-destructive">{result.message}</p> : null}
      {result.kind === "removed" && result.failed > 0 ? <p className="text-xs text-destructive">{result.failed} of their jobs could not be handed back. Force a hand back on each job.</p> : null}
    </>
  );
}

export function SeatActions({ login, state }: { login: string; state: SeatState }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {state === "active" ? null : <NewLink login={login} />}
      {state === "removed" ? null : <Remove login={login} state={state} />}
    </div>
  );
}
