import { DatabaseSync } from "node:sqlite";

const REDUNDANT_INDEXES = `
  CREATE INDEX idx_branch_chunks_branch ON branch_chunks(branch);
  CREATE INDEX idx_branch_symbols_branch ON branch_symbols(branch);
  DROP INDEX idx_branch_call_edges_target;
  CREATE INDEX idx_branch_call_edges_target ON branch_call_edges(branch, to_symbol_id);`;

/** Gives a store the per-branch table layout that releases before 0.38.2-gd.20 created. Keeps its rows. */
export function restoreRowidLayout(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN;");
  for (const [table, key] of [
    ["branch_chunks", "chunk_id"],
    ["branch_symbols", "symbol_id"],
    ["branch_call_edges_pending_gc", "edge_id"],
  ]) {
    const dependents = db
      .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type <> 'table' AND sql IS NOT NULL ORDER BY rowid")
      .all(table) as Array<{ sql: string }>;
    db.exec(`
      CREATE TABLE old (branch TEXT NOT NULL, ${key} TEXT NOT NULL, PRIMARY KEY (branch, ${key}));
      INSERT INTO old SELECT * FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE old RENAME TO ${table};
      ${dependents.map(({ sql }) => `${sql};`).join("\n")}`);
  }
  db.exec(`${REDUNDANT_INDEXES} COMMIT;`);
  db.close();
}
