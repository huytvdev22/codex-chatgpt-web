import { Database, type SQLQueryBindings } from "bun:sqlite";

export interface SqliteStatementLike {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabaseLike {
  exec(sql: string): unknown;
  pragma(statement: string): unknown;
  prepare(sql: string): SqliteStatementLike;
  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult;
  close(): void;
}

function normalizeBindings(params: unknown[]): SQLQueryBindings[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value as SQLQueryBindings;
  });
}

export function openBunSqliteAdapter(databasePath: string): SqliteDatabaseLike {
  const rawDb = new Database(databasePath, { create: true, strict: false });

  return {
    exec(sql: string): void {
      rawDb.exec(sql);
    },
    pragma(statement: string): void {
      rawDb.exec(`PRAGMA ${statement}`);
    },
    prepare(sql: string): SqliteStatementLike {
      const stmt = rawDb.query(sql);
      return {
        run(...params: unknown[]) {
          const res = stmt.run(...normalizeBindings(params));
          return {
            changes: Number(res.changes ?? 0),
            lastInsertRowid: res.lastInsertRowid ?? 0,
          };
        },
        get(...params: unknown[]) {
          const row = stmt.get(...normalizeBindings(params));
          return row === null ? undefined : row;
        },
        all(...params: unknown[]) {
          return stmt.all(...normalizeBindings(params));
        },
      };
    },
    transaction<TArgs extends unknown[], TResult>(
      fn: (...args: TArgs) => TResult,
    ): (...args: TArgs) => TResult {
      const tx = rawDb.transaction(fn);
      return (...args: TArgs) => tx(...args);
    },
    close(): void {
      rawDb.close();
    },
  };
}
