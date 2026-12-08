"use client";

import { AUTONOMY_LABEL, AUTONOMY_LEVELS, type Autonomy, BUGBOT_WAIT_MS, HARNESS_IDS, HARNESSES, type HarnessId, MAX_RUNNING_LIMIT, type RepoPolicy } from "@factory/core";
import { type FormEvent, startTransition, useActionState, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { type RepoPolicyState, saveRepoPolicy } from "../../app/(dashboard)/repos/policy-action";

const STATUS: Partial<Record<RepoPolicyState["kind"], string>> = { saved: "Saved.", unchanged: "Nothing changed." };

const AUTONOMY_HINT: Record<Autonomy, string> = {
  auto: "The factory merges a pull request once nothing blocks it.",
  trial: "The factory says when it would merge, and you press Merge.",
  off: "The factory never merges on its own and hands every pull request to you.",
};

export function RepoPolicyForm({ repo, policy }: { repo: string; policy: RepoPolicy }) {
  const id = useId();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [autonomy, setAutonomy] = useState<Autonomy>(policy.autonomy);
  const [harness, setHarness] = useState<HarnessId | "">(policy.defaultHarness ?? "");
  const [state, action, pending] = useActionState(async (previous: RepoPolicyState, form: FormData) => {
    const next = await saveRepoPolicy(previous, form);
    setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  // A form `action` resets the form after it settles, which would show the old policy in the controlled selects.
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => action(form));
  };
  return (
    <form onSubmit={submit} aria-label={`Policy of ${repo}`} className="mt-2 flex flex-col gap-3 rounded-lg border p-3">
      <h3 className="text-sm font-medium">Policy</h3>
      <input type="hidden" name="repo" value={repo} />
      <input type="hidden" name="requestId" value={requestId} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${id}-autonomy`}>Autonomy</FieldLabel>
          <NativeSelect id={`${id}-autonomy`} name="autonomy" className="w-full" value={autonomy} onChange={(event) => setAutonomy(event.target.value as Autonomy)}>
            {AUTONOMY_LEVELS.map((level) => (
              <NativeSelectOption key={level} value={level}>
                {AUTONOMY_LABEL[level]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>{AUTONOMY_HINT[autonomy]}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-max-running`}>Max running jobs</FieldLabel>
          <Input id={`${id}-max-running`} name="maxRunning" type="number" inputMode="numeric" min={1} max={MAX_RUNNING_LIMIT} step={1} defaultValue={policy.maxRunning ?? ""} placeholder="No repo cap" className="w-32 tabular-nums" />
          <FieldDescription>Leave empty to share the factory-wide cap with every repo.</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-harness`}>Default harness</FieldLabel>
          <NativeSelect id={`${id}-harness`} name="defaultHarness" className="w-full" value={harness} onChange={(event) => setHarness(event.target.value as HarnessId | "")}>
            <NativeSelectOption value="">Workspace default</NativeSelectOption>
            {HARNESS_IDS.map((harnessId) => (
              <NativeSelectOption key={harnessId} value={harnessId}>
                {HARNESSES[harnessId].label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-model`}>Default model</FieldLabel>
          <NativeSelect key={`${harness}:${policy.defaultModel}`} id={`${id}-model`} name="defaultModel" className="w-full" disabled={harness === ""} defaultValue={harness === policy.defaultHarness ? (policy.defaultModel ?? "") : ""}>
            <NativeSelectOption value="">Harness default</NativeSelectOption>
            {harness === ""
              ? null
              : HARNESSES[harness].models.map((model) => (
                  <NativeSelectOption key={model.id} value={model.id}>
                    {model.label}
                  </NativeSelectOption>
                ))}
          </NativeSelect>
        </Field>
        <Field orientation="horizontal" className="sm:col-span-2">
          <input id={`${id}-bugbot`} name="requireBugbot" type="checkbox" defaultChecked={policy.requireBugbot} className="mt-0.5 size-4 shrink-0 accent-primary" />
          <FieldContent>
            <FieldLabel htmlFor={`${id}-bugbot`}>Require Bugbot review</FieldLabel>
            <FieldDescription>
              Holds the factory&apos;s own merge until Bugbot reviews the latest commit. Your Merge is never held and shows a warning instead. If Bugbot never reviews a pull request, the factory hands it to you {BUGBOT_WAIT_MS / 60_000} minutes after its latest commit, or when its checks finish if that is later.
            </FieldDescription>
          </FieldContent>
        </Field>
      </div>
      <div className="flex items-center justify-end gap-3">
        {state.kind === "error" ? <FieldError className="mr-auto">{state.message}</FieldError> : null}
        {STATUS[state.kind] ? (
          <span role="status" className="text-sm text-muted-foreground">
            {STATUS[state.kind]}
          </span>
        ) : null}
        <Button type="submit" size="sm" disabled={pending} aria-label={`Save policy of ${repo}`}>
          {pending ? <Spinner data-icon="inline-start" /> : null}
          Save
        </Button>
      </div>
    </form>
  );
}
