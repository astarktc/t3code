// Runs on a T3 host, under that host's own T3 Code (Electron as Node), to answer what a deploy
// has to know there: active runs, ledger, and whether this build's migrations run on its DB.
// build-host-check.sh bundles it with the checkout's real migrations into one file.
//
//   host-check.mjs status  [<db>]   ledger and active runs; exit 3 when runs are active
//   host-check.mjs dry-run [<db>]   migrate and check a throwaway copy made beside the DB, then delete it
//   host-check.mjs verify  [<db>]   ledger and integrity_check after a deploy
//
// The live DB is only read. Each line is `KEY value`; the last one is `OK` or `FAILED <why>`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { migrationManifest } from "../apps/server/src/persistence/Migrations.ts";
import { layerFromPath } from "../apps/server/src/persistence/Sqlite.ts";

const [mode, dbArg] = process.argv.slice(2);
const dbPath = dbArg ?? NodePath.join(NodeOS.homedir(), ".t3/userdata/statev2.sqlite");
const codeMax = Math.max(...migrationManifest.map(([id]) => id));

const read = <A>(path: string, use: (db: DatabaseSync) => A): A => {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 30_000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
};
const ledger = (db: DatabaseSync) =>
  db
    .prepare("SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id")
    .all() as unknown as ReadonlyArray<{ id: number; name: string }>;

const checkIntegrity = (db: DatabaseSync) => {
  const startedAt = Date.now();
  const check = (db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[])
    .map((row) => row.integrity_check)
    .join("; ");
  console.log(`INTEGRITY ${check} ${Date.now() - startedAt}ms`);
  if (check !== "ok") throw new Error("the DB is damaged");
};

/** A renumbered, renamed or removed migration crash-loops the server or is skipped silently. */
const checkLedger = (rows: ReturnType<typeof ledger>) => {
  const names = new Map<number, string>(migrationManifest);
  const wrong = rows.filter((row) => names.get(row.id) !== row.name);
  console.log(`LEDGER ${rows.at(-1)?.id} code ${codeMax}`);
  // The server itself accepts other names below 55 (README, migration hazard).
  const fatal = wrong.filter((row) => row.id >= 55);
  if (fatal.length > 0) {
    throw new Error(`ledger differs from the code: ${JSON.stringify(fatal.slice(0, 5))}`);
  }
};

const status = () =>
  read(dbPath, (db) => {
    checkLedger(ledger(db));
    const active = db
      .prepare(
        `SELECT r.status, r.thread_id AS thread, json_extract(t.payload_json, '$.title') AS title
         FROM orchestration_v2_projection_runs r
         LEFT JOIN orchestration_v2_projection_threads t USING (thread_id)
         WHERE r.status IN ('running', 'queued', 'starting', 'preparing', 'waiting')`,
      )
      .all();
    console.log(`ACTIVE_RUNS ${active.length}`);
    for (const run of active) console.log(`RUN ${JSON.stringify(run)}`);
    return active.length;
  });

/**
 * A consistent copy of a DB that is in use, without blocking its writers. The open read
 * transaction covers both cases. When it reads through the WAL, checkpoints may move pages into the
 * main file meanwhile, but the WAL cannot restart over the frames they came from. When the WAL was
 * already checkpointed in full, it may restart, but nothing can be moved into the main file. So the
 * copied pair recovers to a committed state, as long as the main file is copied first.
 */
const copyDb = (to: string) =>
  read(dbPath, (db) => {
    db.exec("BEGIN");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    const startedAt = Date.now();
    for (const suffix of ["", "-wal"]) {
      const from = dbPath + suffix;
      if (!NodeFS.existsSync(from)) continue;
      // On macOS only `cp -c` clones; Node's COPYFILE_FICLONE copies every byte there.
      if (process.platform === "darwin") {
        NodeChildProcess.execFileSync("/bin/cp", ["-c", from, to + suffix]);
      } else {
        NodeFS.copyFileSync(from, to + suffix);
      }
    }
    db.exec("COMMIT");
    console.log(`COPIED_MS ${Date.now() - startedAt}`);
  });

const dryRun = async () => {
  // Beside the DB: a clone needs the same volume.
  const dir = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(dbPath), ".fork-dry-run-"));
  try {
    const copy = NodePath.join(dir, "copy.sqlite");
    copyDb(copy);
    read(copy, (db) => checkLedger(ledger(db)));
    const startedAt = Date.now();
    await Effect.runPromise(
      Effect.scoped(Layer.build(layerFromPath(copy))).pipe(Effect.provide(NodeServices.layer)),
    );
    console.log(`MIGRATED_MS ${Date.now() - startedAt}`);
    read(copy, (db) => {
      const rows = ledger(db);
      checkLedger(rows);
      if (rows.at(-1)?.id !== codeMax) throw new Error("the copy did not reach the code's ledger");
      checkIntegrity(db);
    });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
};

const verify = () =>
  read(dbPath, (db) => {
    const rows = ledger(db);
    checkLedger(rows);
    if (rows.at(-1)?.id !== codeMax) throw new Error("the host has not run this build's migrations");
    checkIntegrity(db);
  });

try {
  let code = 0;
  if (mode === "status") code = status() > 0 ? 3 : 0;
  else if (mode === "dry-run") await dryRun();
  else if (mode === "verify") verify();
  else throw new Error("usage: host-check.mjs status|dry-run|verify [<db>]");
  console.log("OK");
  process.exit(code);
} catch (error) {
  console.log(`FAILED ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
