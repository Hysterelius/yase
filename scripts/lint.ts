import { findViolations } from "../packages/core/test/node-check";

const v = await findViolations();
if (v.length) {
  console.error(v.join("\n"));
  process.exit(1);
}
console.log("core is free of Node APIs");
