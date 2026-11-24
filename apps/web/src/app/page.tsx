import { migrationCount } from "@factory/db";
import { requireOwner } from "../owner";
import { db } from "../services";
import { signOut } from "./actions";

export const dynamic = "force-dynamic";

export default async function Home() {
  const owner = await requireOwner();
  const migrations = await migrationCount(db().db);
  return (
    <main>
      <h1>Marshal Factory</h1>
      <p>Signed in as {owner.githubLogin}</p>
      <form action={signOut}>
        <button type="submit">Sign out</button>
      </form>
      <p>{migrations} migrations applied</p>
    </main>
  );
}
