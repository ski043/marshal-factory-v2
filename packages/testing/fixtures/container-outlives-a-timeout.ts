import { test } from "bun:test";
import { runTestContainer } from "../src/containers";

test("starts a container", () => {
  console.log(`container ${runTestContainer(["redis:7.4-alpine", "sleep", "infinity"])}`);
});

test("times out", () => new Promise(() => {}), 50);
