"use client";

import { GitBranchIcon } from "lucide-react";
import { useActionState, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { TASK_MAX } from "@factory/events";
import { createJob } from "../../jobs/actions";

export function NewJobForm({ submissionId, repo }: { submissionId: string; repo: string }) {
  const [state, action, pending] = useActionState(createJob, { error: null });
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
            <Field orientation="horizontal">
              <FieldLabel className="w-auto shrink-0">Repository</FieldLabel>
              <Badge variant="outline" className="font-mono">
                <GitBranchIcon data-icon="inline-start" />
                {repo}
              </Badge>
              <FieldDescription className="text-xs">The only repository in Phase 1.</FieldDescription>
            </Field>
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
