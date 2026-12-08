import { type SetupStepState, setupRemaining } from "@factory/core";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { requireCan } from "../../../principal";
import { setupSteps } from "../../../setup-steps";

export const dynamic = "force-dynamic";

const BADGE: Record<SetupStepState, { label: string; variant: "default" | "outline" | "secondary" }> = {
  done: { label: "Done", variant: "default" },
  todo: { label: "To do", variant: "outline" },
};

export default async function SetupPage() {
  await requireCan("change_settings");
  const steps = await setupSteps();
  const remaining = setupRemaining(steps);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Setup</h1>
        <p className="text-sm text-muted-foreground" data-setup-remaining={remaining}>
          {remaining === 0 ? "Every step is done. The factory is ready for work." : `Follow the steps in order. ${remaining} ${remaining === 1 ? "step is" : "steps are"} left.`}
        </p>
      </header>
      <ol className="flex flex-col divide-y rounded-lg ring-1 ring-foreground/10">
        {steps.map((step, index) => (
          <li key={step.id} data-step={step.id} data-state={step.state} className="flex items-start gap-3 px-4 py-3 text-sm">
            <span className="w-5 shrink-0 text-muted-foreground tabular-nums">{index + 1}.</span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              {step.href ? (
                <Link href={step.href} className="font-medium underline underline-offset-4">
                  {step.title}
                </Link>
              ) : (
                <span className="font-medium">{step.title}</span>
              )}
              {step.detail ? <span className="text-muted-foreground">{step.detail}</span> : null}
            </div>
            {step.optional && step.state === "todo" ? <Badge variant="secondary">Optional</Badge> : <Badge variant={BADGE[step.state].variant}>{BADGE[step.state].label}</Badge>}
          </li>
        ))}
      </ol>
    </main>
  );
}
