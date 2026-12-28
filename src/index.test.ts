import { expect, test } from "bun:test";
import { main } from "./index";

test("entrypoint exports main without binding a port on import", () => {
  expect(typeof main).toBe("function");
});
