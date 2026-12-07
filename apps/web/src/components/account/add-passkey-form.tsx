"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { authClient } from "@/lib/auth-client";
import { errorCodeOf } from "@/lib/auth-error";

/** Better Auth adds a passkey only on a session younger than its freshAge, so an old session is told how to get a fresh one. */
export function addPasskeyError(error: { code?: string | undefined; message?: string | undefined }): string {
  if (errorCodeOf(error) === "SESSION_NOT_FRESH") return "Your sign-in is more than a day old. Sign out and sign in again to add a passkey.";
  return error.message ?? "The passkey was not added.";
}

export function AddPasskeyForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    setPending(true);
    setError(null);
    const result = await authClient.passkey.addPasskey(name ? { name } : undefined);
    setPending(false);
    if (result?.error) return setError(addPasskeyError(result.error));
    form.reset();
    router.refresh();
  }

  return (
    <form onSubmit={add}>
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor="passkey-name">Passkey name (optional)</FieldLabel>
        <div className="flex gap-2">
          <Input id="passkey-name" name="name" autoComplete="off" placeholder="Work laptop" aria-invalid={error ? true : undefined} />
          <Button type="submit" disabled={pending} className="shrink-0">
            {pending ? <Spinner data-icon="inline-start" /> : null}
            Add passkey
          </Button>
        </div>
        {error ? <FieldError>{error}</FieldError> : null}
      </Field>
    </form>
  );
}
