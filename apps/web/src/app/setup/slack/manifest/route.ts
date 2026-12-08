import { slackManifest } from "@factory/sources";
import { authConfig } from "../../../../auth";
import { requireCan } from "../../../../principal";

export async function GET(): Promise<Response> {
  await requireCan("change_settings");
  return new Response(JSON.stringify(slackManifest(authConfig(process.env).baseURL), null, 2), {
    headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="factory-slack-manifest.json"' },
  });
}
