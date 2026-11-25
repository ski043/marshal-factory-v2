import { cachedHealth, checkHealth } from "../../../health";
import { db, pingDatabase } from "../../../services";

const health = cachedHealth(() => checkHealth({ db: () => pingDatabase(db().pool) }));

export async function GET(): Promise<Response> {
  const { status, health: report } = await health();
  return Response.json(report, { status });
}
