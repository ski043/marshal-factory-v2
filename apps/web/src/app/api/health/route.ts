import { checkHealth } from "../../../health";
import { db, keyValue, pingDatabase } from "../../../services";

export async function GET(): Promise<Response> {
  const { status, health } = await checkHealth({
    db: () => pingDatabase(db().pool),
    kv: () => keyValue().ping(),
  });
  return Response.json(health, { status });
}
