import { expect, test } from "bun:test";
import { findViolations } from "./node-check";

test("core uses no Node-only APIs", async () => {
  expect(await findViolations(`${import.meta.dir}/../src`)).toEqual([]);
});
