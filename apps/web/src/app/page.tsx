import { migrationCount } from "@factory/db";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "../auth";
import { db } from "../services";
import { signOut } from "./actions";

export const dynamic = "force-dynamic";

export default async function Home() {
  const session = await auth().api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");
  const migrations = await migrationCount(db().db);
  return (
    <main>
      <h1>Marshal Factory</h1>
      <p>Signed in as {session.user.githubLogin}</p>
      <form action={signOut}>
        <button type="submit">Sign out</button>
      </form>
      <p>{migrations} migrations applied</p>
    </main>
  );
}
