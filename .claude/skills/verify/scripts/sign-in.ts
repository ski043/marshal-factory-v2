import { createDatabase } from "@factory/db";
import { writeFileSync } from "node:fs";
import { authConfig, createAuth } from "../../../../apps/web/src/auth";
import { HUBOT, OCTOCAT, signIn } from "../../../../apps/web/src/test-sign-in";

const [, , out, who = "octocat", invite] = process.argv;
if (!out) throw new Error("usage: sign-in.ts <storage-state.json> [octocat|hubot] [invite-token]");
const profile = who === "hubot" ? HUBOT : OCTOCAT;

const config = authConfig(process.env);
const database = createDatabase(process.env.DATABASE_URL ?? "", 1);
try {
  const { callback } = await signIn(createAuth(config, database.db), profile, config.baseURL, invite);
  const location = callback.headers.get("location") ?? "";
  if (callback.status !== 302 || location.includes("/sign-in/error")) throw new Error(`sign-in as ${profile.login} was refused: ${callback.status} ${location}`);
  const host = new URL(config.baseURL).hostname;
  const cookies = callback.headers.getSetCookie().map((line) => {
    const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
    const at = pair.indexOf("=");
    const maxAge = attributes.find((a) => a.toLowerCase().startsWith("max-age="));
    return {
      name: pair.slice(0, at),
      value: pair.slice(at + 1),
      domain: host,
      path: "/",
      expires: maxAge ? Math.floor(Date.now() / 1000) + Number(maxAge.split("=")[1]) : -1,
      httpOnly: attributes.some((a) => a.toLowerCase() === "httponly"),
      secure: attributes.some((a) => a.toLowerCase() === "secure"),
      sameSite: "Lax" as const,
    };
  });
  writeFileSync(out, JSON.stringify({ cookies, origins: [] }, null, 2));
  console.log(JSON.stringify({ signedIn: profile.login, cookies: cookies.map((c) => c.name), storageState: out }));
} finally {
  await database.end();
}
