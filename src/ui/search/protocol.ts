export interface SearchStats {
  scannedBytes: number;
  skippedBodies: number;
  truncated: boolean;
}

export type SearchWorkerRequest =
  | {
      type: 'search';
      queryId: number;
      pattern: string;
      regex: boolean;
      maxBytesPerBody: number;
      maxTotalBytes: number;
    }
  | {
      type: 'cancel';
      queryId: number;
    };

export type SearchWorkerResponse =
  | { type: 'matches'; queryId: number; ids: string[] }
  | { type: 'progress'; queryId: number; stats: SearchStats }
  | { type: 'done'; queryId: number; stats: SearchStats }
  | { type: 'error'; queryId: number; error: string };
