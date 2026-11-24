// Child process for the kill test: dies between the temp write and the rename.
import { NodeFs } from "../../src/nodefs";

const fs = new NodeFs(process.argv[2]!, { beforeRename: () => process.exit(9) });
await fs.write("n.md", new TextEncoder().encode("new content that must not appear"));
process.exit(0);
