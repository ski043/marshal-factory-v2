"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { checkLinearAgain, type LinearFormState, saveLinear } from "../../app/(dashboard)/setup/linear/actions";

const STATUS: Partial<Record<LinearFormState["kind"], string>> = { checking: "Saved. Checking the key with Linear; reload in a few seconds.", saved: "Saved." };

export function LinearForm({ saved, repos, defaultRepo, oauthClientId }: { saved: boolean; repos: readonly string[]; defaultRepo: string | null; oauthClientId: string | null }) {
  const [state, action, pending] = useActionState(saveLinear, { kind: "idle" });
  return (
    <Card>
      <form action={action} aria-label="Linear connection" className="flex flex-col gap-6">
        <CardContent>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="apiKey">API key</FieldLabel>
              <Input id="apiKey" name="apiKey" type="password" autoComplete="off" required={!saved} placeholder={saved ? "Stored. Paste a new key to replace it." : "lin_api_…"} />
              <FieldDescription>A personal API key from Linear's Settings, Security and access. The factory comments on issues, moves them and makes its webhook with it, so use an admin's key.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="defaultRepo">Default repository</FieldLabel>
              <NativeSelect id="defaultRepo" name="defaultRepo" className="w-full" defaultValue={defaultRepo ?? ""}>
                <NativeSelectOption value="">None: refuse issues with no Repository label</NativeSelectOption>
                {repos.map((repo) => (
                  <NativeSelectOption key={repo} value={repo}>
                    {repo}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldDescription>Where an issue runs when it has no label from the Repository group.</FieldDescription>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="oauthClientId">OAuth client id</FieldLabel>
                <Input id="oauthClientId" name="oauthClientId" autoComplete="off" defaultValue={oauthClientId ?? ""} />
              </Field>
              <Field>
                <FieldLabel htmlFor="oauthClientSecret">OAuth client secret</FieldLabel>
                <Input id="oauthClientSecret" name="oauthClientSecret" type="password" autoComplete="off" placeholder={saved ? "Stored when set. Paste to replace it." : ""} />
              </Field>
            </div>
            <FieldDescription>Optional. A Linear OAuth app lets members link their Linear account on their account page, so their actions show their name.</FieldDescription>
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end gap-3">
          {state.kind === "error" ? <FieldError className="mr-auto">{state.message}</FieldError> : null}
          {STATUS[state.kind] ? (
            <span role="status" className="text-sm text-muted-foreground">
              {STATUS[state.kind]}
            </span>
          ) : null}
          <Button type="submit" disabled={pending}>
            {pending ? <Spinner data-icon="inline-start" /> : null}
            {saved ? "Save" : "Connect Linear"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

export function LinearCheckAgain() {
  const [state, action, pending] = useActionState(checkLinearAgain, { kind: "idle" });
  return (
    <form action={action} aria-label="Check the Linear connection again" className="flex items-center gap-3">
      <Button type="submit" variant="outline" size="sm" disabled={pending}>
        {pending ? <Spinner data-icon="inline-start" /> : null}
        Check again
      </Button>
      {state.kind === "error" ? <FieldError>{state.message}</FieldError> : null}
      {state.kind === "checking" ? (
        <span role="status" className="text-sm text-muted-foreground">
          Checking the key with Linear; reload in a few seconds.
        </span>
      ) : null}
    </form>
  );
}
