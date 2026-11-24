import { migrationCount } from "@factory/db";
import { db } from "../services";

export const dynamic = "force-dynamic";

export default async function Home() {
  const migrations = await migrationCount(db().db);
  return (
    <main>
      <h1>Marshal Factory</h1>
      <p>{migrations} migrations applied</p>
    </main>
  );
}
