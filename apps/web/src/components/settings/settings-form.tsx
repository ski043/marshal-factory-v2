"use client";

import { type ConnectionMethod, HARNESS_IDS, HARNESSES, type HarnessId, MAX_RUNNING_LIMIT, type ProviderId, turnCredentialSource, type WorkspaceSettings } from "@factory/core";
import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { saveSettings, type SettingsState } from "../../app/(dashboard)/settings/actions";

const STATUS: Partial<Record<SettingsState["kind"], string>> = { saved: "Saved.", unchanged: "Nothing changed." };

export function SettingsForm({ settings, connected }: { settings: WorkspaceSettings; connected: Partial<Record<ProviderId, ConnectionMethod>> }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [harness, setHarness] = useState<HarnessId>(settings.defaultHarness);
  const [state, action, pending] = useActionState(async (previous: SettingsState, form: FormData) => {
    const next = await saveSettings(previous, form);
    setRequestId(crypto.randomUUID());
    return next;
  }, { kind: "idle" });
  return (
    <Card>
      <form action={action} aria-label="Settings" className="flex flex-col gap-6">
        <CardContent>
          <input type="hidden" name="requestId" value={requestId} />
          <FieldGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="defaultHarness">Default harness</FieldLabel>
                <NativeSelect id="defaultHarness" name="defaultHarness" className="w-full" value={harness} onChange={(event) => setHarness(event.target.value as HarnessId)}>
                  {HARNESS_IDS.map((id) => (
                    <NativeSelectOption key={id} value={id}>
                      {turnCredentialSource(id, connected[id] ?? null, null) ? HARNESSES[id].label : `${HARNESSES[id].label} (not connected)`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <Field>
                <FieldLabel htmlFor="defaultModel">Default model</FieldLabel>
                <NativeSelect key={`${harness}:${settings.defaultModel}`} id="defaultModel" name="defaultModel" className="w-full" defaultValue={harness === settings.defaultHarness ? (settings.defaultModel ?? "") : ""}>
                  <NativeSelectOption value="">Harness default</NativeSelectOption>
                  {HARNESSES[harness].models.map((model) => (
                    <NativeSelectOption key={model.id} value={model.id}>
                      {model.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="maxRunning">Max running jobs</FieldLabel>
              <Input id="maxRunning" name="maxRunning" type="number" inputMode="numeric" min={1} max={MAX_RUNNING_LIMIT} step={1} required defaultValue={settings.maxRunning} className="w-32 tabular-nums" />
              <FieldDescription>Jobs past this many wait at queued until a running one ends. Lowering it stops no running job.</FieldDescription>
            </Field>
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
            Save
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
