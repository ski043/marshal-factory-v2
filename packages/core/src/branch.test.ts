import { expect, test } from "bun:test";
import { attemptBranch } from "./branch";

test("the first attempt's branch has no suffix; later attempts count from a2", () => {
  expect([1, 2, 3].map((n) => attemptBranch("FAC-5", n))).toEqual(["factory/FAC-5", "factory/FAC-5-a2", "factory/FAC-5-a3"]);
});
