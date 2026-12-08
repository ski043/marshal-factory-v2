import type { ModelSpend } from "@factory/core";
import { computeText, modelSpendText } from "../live/format";

export function Spend({ model, computeSeconds, empty, suffix }: { model: ModelSpend; computeSeconds: number | null; empty?: string | undefined; suffix?: string | undefined }) {
  const spent = modelSpendText(model, empty);
  const compute = computeSeconds !== null && computeSeconds > 0 ? computeText(computeSeconds) : null;
  return (
    <span className="tabular-nums">
      <span title={spent.title ?? undefined}>
        {spent.text}
        {suffix}
      </span>
      {compute ? <span title={compute.title ?? undefined}> · {compute.text}</span> : null}
    </span>
  );
}
