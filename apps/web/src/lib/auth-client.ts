import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";

/** Reaches only the passkey ceremony routes; every other Better Auth call runs on the server through `auth().api`. */
export const authClient = createAuthClient({ plugins: [passkeyClient()] });
