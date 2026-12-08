import { saveGitHubApp, storedGitHubApp } from "@factory/db";
import { convertManifest, SETUP_PATH } from "@factory/github";
import { type NextRequest, NextResponse } from "next/server";
import { authConfig } from "../../../../auth";
import { completeManifest, MANIFEST_STATE_CONTEXT } from "../../../../github-app";
import { acceptState } from "../../../../oauth-state";
import { requireCan } from "../../../../principal";
import { db, sealingKey } from "../../../../services";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const owner = await requireCan("change_settings");
  const config = authConfig(process.env);
  const params = request.nextUrl.searchParams;
  const database = db().db;
  const stateValid = await acceptState(database, config.secret, MANIFEST_STATE_CONTEXT, owner.sessionId, params.get("state"), Date.now());
  const outcome = await completeManifest(
    {
      stored: () => storedGitHubApp(database),
      convert: (code) => convertManifest(code),
      save: (app, secrets) => saveGitHubApp(database, sealingKey(), app, secrets),
    },
    { code: params.get("code"), stateValid, owner: owner.login },
  );
  const result = outcome.kind === "refused" ? outcome.reason : outcome.kind;
  console.info(JSON.stringify({ level: "info", msg: "github app manifest callback", result }));
  return NextResponse.redirect(new URL(`${SETUP_PATH}?result=${result}`, config.baseURL), 303);
}
