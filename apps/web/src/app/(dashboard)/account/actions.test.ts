import { beforeEach, expect, mock, test } from "bun:test";
import { redirect } from "next/navigation";

let signedIn = false;
const deleted: { id: string }[] = [];

mock.module("../../../principal", () => ({
  requirePrincipal: async () => (signedIn ? { id: "user-1" } : redirect("/sign-in")),
}));
mock.module("../../../auth", () => ({
  auth: () => ({ api: { deletePasskey: async ({ body }: { body: { id: string } }) => void deleted.push(body) } }),
}));
mock.module("next/headers", () => ({ headers: async () => new Headers() }));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));

const { removePasskey } = await import("./actions");

const idForm = (id: string) => {
  const form = new FormData();
  form.set("id", id);
  return form;
};

beforeEach(() => {
  signedIn = false;
  deleted.length = 0;
});

test("a signed-out request is sent to sign-in and removes nothing", async () => {
  const error = (await removePasskey(idForm("pk-1")).then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT;replace;/sign-in;");
  expect(deleted).toEqual([]);
});

test("a signed-in person removes the passkey they name", async () => {
  signedIn = true;
  await removePasskey(idForm("pk-1"));
  expect(deleted).toEqual([{ id: "pk-1" }]);
});
