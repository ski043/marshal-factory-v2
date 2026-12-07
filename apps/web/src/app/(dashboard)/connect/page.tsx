import { HARNESS_IDS, HARNESSES, isProviderId } from "@factory/core";
import { listConnections } from "@factory/db";
import { ProviderCard, ServerKeyCard } from "@/components/connect/harness-card";
import { requireOwner } from "../../../owner";
import { db } from "../../../services";
import { noticeOf } from "./result";

export const dynamic = "force-dynamic";

export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; provider?: string | string[] }> }) {
  await requireOwner();
  const { result, provider } = await searchParams;
  const notice = noticeOf(result, provider);
  const connections = new Map((await listConnections(db().db)).map((row) => [row.provider, row]));
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Connect</h1>
        <p className="text-sm text-muted-foreground">The harnesses a job can run on. Keys are sealed when saved and never shown again.</p>
      </header>
      {notice ? (
        <p role="status" className="rounded-lg border px-3 py-2 text-sm">
          {notice}
        </p>
      ) : null}
      <div className="flex flex-col gap-4">
        {HARNESS_IDS.map((id) =>
          isProviderId(id) ? <ProviderCard key={id} spec={HARNESSES[id]} provider={id} connection={connections.get(id) ?? null} /> : <ServerKeyCard key={id} spec={HARNESSES[id]} />,
        )}
      </div>
    </main>
  );
}
