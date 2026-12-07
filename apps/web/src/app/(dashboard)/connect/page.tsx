import { HARNESS_IDS, HARNESSES, isLiveLogin, isProviderId } from "@factory/core";
import { latestLogins, listConnections } from "@factory/db";
import { ProviderCard, ServerKeyCard } from "@/components/connect/harness-card";
import { LoginPoller } from "@/components/connect/login-panel";
import { requireCan } from "../../../principal";
import { db } from "../../../services";
import { noticeOf } from "./result";

export const dynamic = "force-dynamic";

export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; provider?: string | string[] }> }) {
  await requireCan("change_settings");
  const { result, provider } = await searchParams;
  const notice = noticeOf(result, provider);
  const [connectionRows, loginRows] = await Promise.all([listConnections(db().db), latestLogins(db().db)]);
  const connections = new Map(connectionRows.map((row) => [row.provider, row]));
  const logins = new Map(loginRows.map((row) => [row.provider, row]));
  const now = new Date();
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
      <LoginPoller open={loginRows.some((login) => isLiveLogin(login, now))} />
      <div className="flex flex-col gap-4">
        {HARNESS_IDS.map((id) =>
          isProviderId(id) ? (
            <ProviderCard key={id} spec={HARNESSES[id]} provider={id} connection={connections.get(id) ?? null} login={logins.get(id) ?? null} now={now} />
          ) : <ServerKeyCard key={id} spec={HARNESSES[id]} />,
        )}
      </div>
    </main>
  );
}
