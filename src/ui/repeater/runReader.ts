import { openDb, type Database } from '../../shared/db';
import type { RepeaterRun } from '../../shared/model';

export interface RunReader {
  /** One run by id (a keyed get on repeaterRuns, not a scan of the tab's runs). */
  get(id: string): Promise<RepeaterRun | undefined>;
  close(): void;
}

/**
 * Reads single runs from IndexedDB. The service worker is the only writer of repeaterRuns, so the UI only ever
 * reads; the connection is opened on first use, dropped when the browser closes it, and closed with the reader.
 */
export function createRunReader(open: (onGone: () => void) => Promise<Database> = openDb): RunReader {
  let connection: Promise<Database> | undefined;
  let closed = false;

  const connect = (): Promise<Database> => {
    if (!connection) {
      const opening: Promise<Database> = open(() => {
        if (connection === opening) connection = undefined;
      });
      connection = opening;
      opening.then(
        db => {
          if (closed) db.close();
        },
        () => {
          if (connection === opening) connection = undefined;
        },
      );
    }
    return connection;
  };

  const drop = async () => {
    const current = connection;
    connection = undefined;
    if (current) (await current.catch(() => undefined))?.close();
  };

  return {
    async get(id) {
      try {
        return await (await connect()).get('repeaterRuns', id);
      } catch (err) {
        // The browser may have closed the cached connection between calls: retry once on a fresh one.
        if (!(err instanceof Error) || err.name !== 'InvalidStateError') throw err;
        await drop();
        return (await connect()).get('repeaterRuns', id);
      }
    },
    close() {
      closed = true;
      void drop();
    },
  };
}
