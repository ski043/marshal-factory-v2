"use client";

import type { ProviderId } from "@factory/core";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { saveApiKey, saveSetupToken } from "../../app/(dashboard)/connect/actions";

const FORMS = {
  api_key: { action: saveApiKey, field: "apiKey", slug: "api-key", label: "API key", replacing: "Replace with an API key", placeholder: (label: string) => `${label} API key`, help: null },
  setup_token: {
    action: saveSetupToken,
    field: "token",
    slug: "setup-token",
    label: "Subscription token",
    replacing: "Replace with a subscription token",
    placeholder: () => "sk-ant-oat01-…",
    help: "Run claude setup-token on your own machine and paste the token it prints.",
  },
} as const;

export function CredentialForm({ kind, provider, label, replacing }: { kind: keyof typeof FORMS; provider: ProviderId; label: string; replacing: boolean }) {
  const form = FORMS[kind];
  const [state, action, pending] = useActionState(form.action, { error: null });
  const id = `${provider}-${form.slug}`;
  return (
    <form action={action} data-credential-form={kind}>
      <input type="hidden" name="provider" value={provider} />
      <Field data-invalid={state.error ? true : undefined}>
        <FieldLabel htmlFor={id}>{replacing ? form.replacing : form.label}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={id}
            name={form.field}
            type="password"
            required
            autoComplete="off"
            spellCheck={false}
            aria-invalid={state.error ? true : undefined}
            placeholder={form.placeholder(label)}
            className="font-mono placeholder:font-sans"
          />
          <Button type="submit" disabled={pending} className="shrink-0">
            {pending ? <Spinner data-icon="inline-start" /> : null}
            Save
          </Button>
        </div>
        {form.help ? <FieldDescription>{form.help}</FieldDescription> : null}
        {state.error ? <FieldError>{state.error}</FieldError> : null}
      </Field>
    </form>
  );
}
