import { harnessLabel, modelLabel, SANDBOX_USD_PER_HOUR, type SpendLine, totalTokens } from "@factory/core";
import { spendSummary } from "@factory/db";
import Link from "next/link";
import type { ReactNode } from "react";
import { PeriodFields } from "@/components/list-filters";
import { LocalTime } from "@/components/local-time";
import { ComputeCell, ModelPriceCell, TokensCell } from "@/components/spend-cells";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { computePrice, formatTokens, formatUsd } from "@/live/format";
import { type SearchParams, spendViewOf } from "../../../list-query";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";

export const dynamic = "force-dynamic";

export default async function SpendPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requirePrincipal();
  const now = new Date();
  const view = spendViewOf(await searchParams, now);
  const summary = await spendSummary(db().db, view.period, now);
  const { total } = summary;
  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Spend</h1>
        <p className="text-sm text-muted-foreground">
          Model spend and the compute estimate by agent, model and repository, from <LocalTime iso={view.period.from.toISOString()} format="day" /> to <LocalTime iso={new Date(Math.min(view.period.to.getTime(), now.getTime())).toISOString()} format="day" />.
        </p>
      </header>
      <form action="/spend" aria-label="Period" className="flex flex-wrap items-end gap-3">
        <PeriodFields choice={view.choice} from={view.from} to={view.to} all={null} />
        <Button type="submit" size="sm">
          Apply
        </Button>
      </form>
      <section aria-label="Totals" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Total label="Model spend" title="What the harnesses priced. Codex and Cursor report no price; their turns count in Tokens.">
          {total.model.usd === null ? "no price" : formatUsd(total.model.usd)}
        </Total>
        <Total label="Compute estimate" title={`Up to $${SANDBOX_USD_PER_HOUR.toFixed(3)} an hour while a sandbox is awake. Render records no suspend, so each piece of work counts until 15 minutes after it ends.`}>
          {total.computeSeconds > 0 ? computePrice(total.computeSeconds) : "none"}
        </Total>
        <Total label="Tokens">{total.model.tokens === null ? "none" : formatTokens(totalTokens(total.model.tokens))}</Total>
        <Total label="Turns" title="Turns that ran and ended in the period. Not metered turns reported neither a price nor tokens.">
          {total.turns}
          {total.model.unmeteredTurns > 0 ? <span className="ml-1 text-sm font-normal text-muted-foreground">({total.model.unmeteredTurns} not metered)</span> : null}
        </Total>
      </section>
      <Breakdown title="By agent" rows={summary.byHarness.map((g) => ({ key: g.harness, name: harnessLabel(g.harness), line: g.line }))} />
      <Breakdown title="By model" rows={summary.byModel.map((g) => ({ key: `${g.harness}:${g.model ?? ""}`, name: `${harnessLabel(g.harness)} · ${g.model === null ? "Default" : modelLabel(g.model)}`, line: g.line }))} />
      <Breakdown title="By repository" rows={summary.byRepo.map((g) => ({ key: g.repo, name: g.repo, line: g.line }))} />
      <p className="text-sm text-muted-foreground">
        A turn counts in the period it ended in, under its job&apos;s agent and repository and the model it ran on. Compute counts each sandbox&apos;s awake time inside the period, under its job&apos;s agent, model and repository. Each job&apos;s own numbers are on the{" "}
        <Link href="/jobs" className="text-foreground underline underline-offset-4">
          jobs list
        </Link>
        .
      </p>
    </main>
  );
}

function Total({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <Card size="sm" title={title}>
      <CardHeader>
        <CardDescription>{label}</CardDescription>
      </CardHeader>
      <CardContent>
        <p className="text-xl font-semibold tabular-nums">{children}</p>
      </CardContent>
    </Card>
  );
}

function Breakdown({ title, rows }: { title: string; rows: { key: string; name: string; line: SpendLine }[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing ran in this period.</p>
        ) : (
          <Table aria-label={title}>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Model spend</TableHead>
                <TableHead className="text-right">Compute</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="text-right">Turns</TableHead>
                <TableHead className="text-right">Not metered</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(({ key, name, line }) => (
                <TableRow key={key} data-key={key}>
                  <TableCell className="font-medium">{name}</TableCell>
                  <ModelPriceCell model={line.model} />
                  <ComputeCell seconds={line.computeSeconds} />
                  <TokensCell tokens={line.model.tokens} />
                  <TableCell className="text-right tabular-nums">{line.turns}</TableCell>
                  <TableCell className="text-right tabular-nums">{line.model.unmeteredTurns}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
