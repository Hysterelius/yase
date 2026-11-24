import { afterEach, expect, test } from "bun:test";
import { World } from "./world";

let w: World;
afterEach(() => w?.close());

test("upload then pull", async () => {
  w = await World.create();
  const [a, b] = w.devices as [any, any];
  a.fs.put("Note.md", "hello\n");
  a.fs.put("dir/x.bin", new Uint8Array([1, 2, 3]));
  const r = await w.sync(a);
  expect(r.commitId).not.toBeNull();
  const r2 = await w.sync(b);
  expect(r2.written).toBe(2);
  expect(b.fs.text("Note.md")).toBe("hello\n");
  const r3 = await w.sync(b);
  expect(r3.requests).toBe(1);
  expect(r3.commitId).toBeNull();
});
