import { headers } from "next/headers";
import { AddPasskeyForm } from "@/components/account/add-passkey-form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { auth } from "../../../auth";
import { requirePrincipal } from "../../../principal";
import { removePasskey } from "./actions";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const me = await requirePrincipal();
  const passkeys = await auth().api.listPasskeys({ headers: await headers() });
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Account</h1>
        <p className="text-sm text-muted-foreground">Signed in as {me.login}.</p>
      </header>
      <Card>
        <CardHeader>
          <CardTitle>Passkeys</CardTitle>
          <CardDescription>A passkey signs you in without GitHub. It stops working if you lose access to this factory.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {passkeys.length === 0 ? (
            <p className="text-sm text-muted-foreground">No passkeys yet.</p>
          ) : (
            <ul aria-label="Passkeys" className="flex flex-col divide-y rounded-lg border">
              {passkeys.map((passkey) => (
                <li key={passkey.id} data-passkey={passkey.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-sm font-medium">{passkey.name || "Unnamed passkey"}</span>
                    <span className="text-xs text-muted-foreground">
                      Added <time dateTime={new Date(passkey.createdAt).toISOString()}>{new Date(passkey.createdAt).toISOString().slice(0, 10)}</time>
                    </span>
                  </div>
                  <form action={removePasskey}>
                    <input type="hidden" name="id" value={passkey.id} />
                    <Button type="submit" variant="outline" size="sm" aria-label={`Remove ${passkey.name || "unnamed passkey"}`}>
                      Remove
                    </Button>
                  </form>
                </li>
              ))}
            </ul>
          )}
          <AddPasskeyForm />
        </CardContent>
      </Card>
    </main>
  );
}
