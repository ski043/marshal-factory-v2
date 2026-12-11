"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { type ConnectionMethod, HARNESS_IDS, HARNESSES, type HarnessId, type JobHarness, type ProviderId, turnCredentialSource } from "@factory/core";
import { TASK_MAX } from "@factory/events";
import { type ActionState, createJob } from "../../jobs/actions";

// Ids this tab has submitted. A soft Back remounts the form with the server's old id, so it must not reuse one.
const spent = new Set<string>();

type Connected = Partial<Record<ProviderId, ConnectionMethod>>;

const usable = (harness: HarnessId, connected: Connected) => turnCredentialSource(harness, connected[harness] ?? null, null) !== null;

export type RepoOption = { fullName: string; preset: JobHarness };

/** `preset` is the workspace default, and each repo's own preset already falls back to it. */
export function NewJobForm({ submissionId: rendered, repos, connected, preset: workspace }: { submissionId: string; repos: readonly RepoOption[]; connected: Connected; preset: JobHarness }) {
  const [submissionId, setSubmissionId] = useState(() => (spent.has(rendered) ? crypto.randomUUID() : rendered));
  const presetOf = (fullName: string): JobHarness => {
    const chosen = repos.find((option) => option.fullName === fullName)?.preset ?? workspace;
    if (usable(chosen.harness, connected)) return chosen;
    return { harness: HARNESS_IDS.find((id) => usable(id, connected)) ?? chosen.harness, model: null };
  };
  const [repo, setRepo] = useState(repos.length === 1 ? (repos[0]?.fullName ?? "") : "");
  const preset = presetOf(repo);
  const [harness, setHarness] = useState<HarnessId>(preset.harness);
  const [state, action, pending] = useActionState((previous: ActionState, form: FormData) => {
    spent.add(String(form.get("submissionId")));
    return createJob(previous, form);
  }, { error: null });
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setSubmissionId(crypto.randomUUID());
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  const form = useRef<HTMLFormElement>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>New job</CardTitle>
        <CardDescription>Describe the change. An agent works on it in its own sandbox and reports each stage here.</CardDescription>
      </CardHeader>
      <form ref={form} action={action} className="flex flex-col gap-6">
        <CardContent>
          <input type="hidden" name="submissionId" value={submissionId} />
          <FieldGroup>
            <Field data-invalid={state.error ? true : undefined}>
              <FieldLabel htmlFor="task">Task</FieldLabel>
              <Textarea
                id="task"
                name="task"
                rows={5}
                required
                maxLength={TASK_MAX}
                aria-invalid={state.error ? true : undefined}
                placeholder="Add a /health route that returns the build's commit sha"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.current?.requestSubmit();
                }}
              />
              {state.error ? <FieldError>{state.error}</FieldError> : null}
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="repo">Repository</FieldLabel>
                <NativeSelect
                  id="repo"
                  name="repo"
                  className="w-full font-mono"
                  required
                  value={repo}
                  onChange={(event) => {
                    setRepo(event.target.value);
                    setHarness(presetOf(event.target.value).harness);
                  }}
                >
                  {repos.length > 1 ? (
                    <NativeSelectOption value="" disabled>
                      Pick a repository
                    </NativeSelectOption>
                  ) : null}
                  {repos.map((option) => (
                    <NativeSelectOption key={option.fullName} value={option.fullName}>
                      {option.fullName}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <Field>
                <FieldLabel htmlFor="harness">Harness</FieldLabel>
                <NativeSelect id="harness" name="harness" className="w-full" value={harness} onChange={(event) => setHarness(event.target.value as HarnessId)}>
                  {HARNESS_IDS.map((id) => (
                    <NativeSelectOption key={id} value={id} disabled={!usable(id, connected)}>
                      {usable(id, connected) ? HARNESSES[id].label : `${HARNESSES[id].label} (not connected)`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <Field>
                <FieldLabel htmlFor="model">Model</FieldLabel>
                <NativeSelect key={`${repo}:${harness}`} id="model" name="model" className="w-full" defaultValue={harness === preset.harness ? (preset.model ?? "") : ""}>
                  <NativeSelectOption value="">Default</NativeSelectOption>
                  {HARNESSES[harness].models.map((model) => (
                    <NativeSelectOption key={model.id} value={model.id}>
                      {model.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            </div>
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end gap-3">
          <span className="text-xs text-muted-foreground">
            <kbd className="font-mono">⌘</kbd> <kbd className="font-mono">Enter</kbd>
          </span>
          <Button type="submit" disabled={pending} className="press">
            {pending ? <Spinner data-icon="inline-start" /> : null}
            {pending ? "Starting" : "Start job"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
