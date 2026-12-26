import type { Knex } from 'knex';

/**
 * Runs one read in its own `READ ONLY` transaction. Each setting is applied with
 * `SET LOCAL`, so it ends with the transaction. A session-level `SET` would stay
 * on the server connection behind a pooler in transaction mode, which hands that
 * connection to the merchant's own application next (#44689).
 *
 * Knex commits or rolls back before the connection returns to the pool.
 */
export async function readInTransaction<T>(
  db: Knex,
  localSettings: readonly string[],
  run: (trx: Knex.Transaction) => PromiseLike<T>,
): Promise<T> {
  let failure: { error: unknown } | undefined;
  try {
    return await db.transaction(
      async (trx) => {
        try {
          for (const setting of localSettings) await trx.raw(`SET LOCAL ${setting}`);
          return await run(trx);
        } catch (error) {
          failure = { error };
          throw error;
        }
      },
      { readOnly: true },
    );
  } catch (error) {
    // On a dead connection the ROLLBACK fails too; report the query's own error.
    throw failure ? failure.error : error;
  }
}
