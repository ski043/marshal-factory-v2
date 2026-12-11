import { type ModelSpend, totalTokens, type TurnTokens } from "@factory/core";
import { TableCell } from "@/components/ui/table";
import { computePrice, computeText, formatTokens, formatUsd, modelSpendText, tokensTitle } from "../live/format";

const NONE = <span className="text-muted-foreground">-</span>;

const unmeteredText = (n: number) => `${n} ${n === 1 ? "turn" : "turns"} not metered`;

export function ModelPriceCell({ model }: { model: ModelSpend }) {
  const unmetered = model.unmeteredTurns > 0 ? unmeteredText(model.unmeteredTurns) : null;
  const unpriced = model.usd !== null && model.unpricedTokens !== null ? `${formatTokens(totalTokens(model.unpricedTokens))} tokens with no price` : null;
  return (
    <TableCell className="text-right tabular-nums" title={modelSpendText(model).title ?? undefined}>
      {model.usd !== null ? formatUsd(model.usd) : model.tokens !== null ? <span className="text-muted-foreground">no price</span> : unmetered ? <span className="text-muted-foreground">not metered</span> : NONE}
      {[unpriced, model.usd !== null ? unmetered : null].map((note) => (note ? <span key={note} className="block text-xs text-muted-foreground">+ {note}</span> : null))}
    </TableCell>
  );
}

export function ComputeCell({ seconds }: { seconds: number }) {
  return (
    <TableCell className="text-right tabular-nums" title={seconds > 0 ? (computeText(seconds).title ?? undefined) : undefined}>
      {seconds > 0 ? computePrice(seconds) : NONE}
    </TableCell>
  );
}

export function TokensCell({ tokens }: { tokens: TurnTokens | null }) {
  return (
    <TableCell className="text-right tabular-nums" title={tokens ? tokensTitle(tokens) : undefined}>
      {tokens ? formatTokens(totalTokens(tokens)) : NONE}
    </TableCell>
  );
}
