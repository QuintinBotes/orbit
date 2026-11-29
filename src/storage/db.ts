import { createRequire } from 'node:module';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { OrbitError } from '../core/errors.ts';
import { suppressSqliteExperimentalWarning } from '../core/warnings.ts';
import { MIGRATIONS } from './schema.ts';

const require = createRequire(import.meta.url);

export type Row = Record<string, SQLInputValue>;

export interface OrbitDb {
  readonly path: string;
  readonly raw: DatabaseSync;
  /**
   * Run `fn` inside BEGIN IMMEDIATE (outermost call) or a SAVEPOINT (nested).
   * IMMEDIATE takes the write lock up front, so two controllers can never both
   * read a run, decide, and then race to write. `fn` must be synchronous:
   * nothing may await while the write lock is held.
   */
  tx<T>(fn: () => T): T;
  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[];
  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number };
  close(): void;
}

export function openDb(path: string, options: { busyTimeoutMs?: number; migrations?: readonly string[]; readOnly?: boolean } = {}): OrbitDb {
  suppressSqliteExperimentalWarning();
  const { DatabaseSync: Database } = require('node:sqlite') as typeof import('node:sqlite');
  if (path !== ':memory:' && !options.readOnly) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { readOnly: options.readOnly ?? false });
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 10_000)}`);
  if (path !== ':memory:' && !options.readOnly) db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = FULL');
  if (!options.readOnly) migrate(db, options.migrations ?? MIGRATIONS);

  let depth = 0;
  let savepoint = 0;

  const api: OrbitDb = {
    path,
    raw: db,
    tx<T>(fn: () => T): T {
      if (depth > 0) {
        const name = `sp_${++savepoint}`;
        db.exec(`SAVEPOINT ${name}`);
        depth++;
        try {
          const result = fn();
          db.exec(`RELEASE ${name}`);
          return result;
        } catch (err) {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw err;
        } finally {
          depth--;
        }
      }
      db.exec('BEGIN IMMEDIATE');
      depth = 1;
      try {
        const result = fn();
        if (result instanceof Promise) {
          throw new Error('OrbitDb.tx callback returned a Promise; transactions must be synchronous');
        }
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* already rolled back by SQLite */
        }
        throw err;
      } finally {
        depth = 0;
      }
    },
    get<T>(sql: string, ...params: SQLInputValue[]) {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    all<T>(sql: string, ...params: SQLInputValue[]) {
      return db.prepare(sql).all(...params) as T[];
    },
    run(sql: string, ...params: SQLInputValue[]) {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    close() {
      db.close();
    },
  };
  return api;
}

const userVersion = (db: DatabaseSync): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

function refuseNewer(version: number, migrations: readonly string[]): void {
  if (version > migrations.length) throw new Error(`database is at schema version ${version}, newer than this Orbit (${migrations.length}). Upgrade Orbit.`);
}

/** Bring `db` to the last of `migrations`, one transaction per migration; exported for its tests. */
export function migrate(db: DatabaseSync, migrations: readonly string[]): void {
  const current = userVersion(db);
  refuseNewer(current, migrations);
  for (let v = current; v < migrations.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Another opener may have migrated between the read above and the write lock (issue #190): read it again under the lock.
      const at = userVersion(db);
      refuseNewer(at, migrations);
      if (at > v) {
        db.exec('COMMIT');
        continue;
      }
      if (current >= 1) {
        const leases = db.prepare('SELECT run_id, owner_id FROM leases WHERE expires_at > ? ORDER BY run_id').all(Date.now()) as { run_id: string; owner_id: string }[];
        if (leases.length > 0) {
          throw new OrbitError('CONCURRENT_UPDATE', `Cannot migrate the state database while an older Orbit is driving these runs: ${leases.map((lease) => `${lease.run_id} (owner ${lease.owner_id})`).join(', ')}. Let the runs finish, stop them, or use that same Orbit version until their leases end.`, { leases });
        }
      }
      db.exec(migrations[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
