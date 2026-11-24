import { checkHealth } from "../../../health";
import { db, keyValue } from "../../../services";

export async function GET(): Promise<Response> {
  const { status, health } = await checkHealth({
    db: () => db().pool.query("select 1"),
    kv: () => keyValue().ping(),
  });
  return Response.json(health, { status });
}
