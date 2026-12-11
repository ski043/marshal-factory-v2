import { loadSettings, listConnections } from "@factory/db";
import { SettingsForm } from "@/components/settings/settings-form";
import { requireCan } from "../../../principal";
import { db } from "../../../services";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  await requireCan("change_settings");
  const [settings, connections] = await Promise.all([loadSettings(db().db), listConnections(db().db)]);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
        <p className="text-sm text-muted-foreground">Defaults for every job in this factory. A job filed from an issue runs on the default harness and model; the New job form starts on them.</p>
      </header>
      <SettingsForm settings={settings} connected={Object.fromEntries(connections.map((row) => [row.provider, row.method]))} />
    </main>
  );
}
