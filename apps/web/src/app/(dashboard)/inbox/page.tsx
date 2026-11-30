import { InboxList } from "@/components/inbox/inbox-list";
import { requirePrincipal } from "../../../principal";

export const dynamic = "force-dynamic";

export default async function InboxPage() {
  await requirePrincipal();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-sm text-muted-foreground">The jobs that need a person, most urgent first.</p>
      </header>
      <InboxList />
    </main>
  );
}
