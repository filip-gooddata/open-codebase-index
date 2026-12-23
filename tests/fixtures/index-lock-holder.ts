import { acquireIndexLock, releaseIndexLock } from "../../src/indexer/index-lock.js";

// Stands in for a session in another process that is refreshing the shared store.
const indexPath = process.argv[2];
if (!indexPath) throw new Error("An index path is required");
const lease = acquireIndexLock(indexPath, "index");
process.on("message", () => {
  releaseIndexLock(lease);
  process.exit(0);
});
process.send?.("held");
