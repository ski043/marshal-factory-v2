"use client";

import type { ProviderId } from "@factory/core";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { saveApiKey } from "../../app/(dashboard)/connect/actions";

export function ApiKeyForm({ provider, label, replacing }: { provider: ProviderId; label: string; replacing: boolean }) {
  const [state, action, pending] = useActionState(saveApiKey, { error: null });
  const id = `${provider}-api-key`;
  return (
    <form action={action}>
      <input type="hidden" name="provider" value={provider} />
      <Field data-invalid={state.error ? true : undefined}>
        <FieldLabel htmlFor={id}>{replacing ? "Replace with an API key" : "API key"}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={id}
            name="apiKey"
            type="password"
            required
            autoComplete="off"
            spellCheck={false}
            aria-invalid={state.error ? true : undefined}
            placeholder={`${label} API key`}
            className="font-mono placeholder:font-sans"
          />
          <Button type="submit" disabled={pending} className="shrink-0">
            {pending ? <Spinner data-icon="inline-start" /> : null}
            Save
          </Button>
        </div>
        {state.error ? <FieldError>{state.error}</FieldError> : null}
      </Field>
    </form>
  );
}
