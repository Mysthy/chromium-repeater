import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listExchangesPage, listRecordings } from '../../shared/db';
import type { PortMessage, TabCaptureState } from '../../shared/messages';
import type { ExchangeSummary, Recording } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import { formatBytes } from '../lib/format';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { createSearchWorker } from '../search/client';
import type { SearchStats, SearchWorkerRequest, SearchWorkerResponse } from '../search/protocol';
import { ExchangeInspector } from './ExchangeInspector';
import { exportFilteredHistory, type ExportFormat } from './export';
import { DEFAULT_HISTORY_FILTER, filterExchanges, type HistoryFilter } from './filter';
import { FilterBar } from './FilterBar';
import { HistoryGrid } from './HistoryGrid';
import { RecordingsPanel } from './RecordingsPanel';
import { MAX_IN_MEMORY_SUMMARIES, mergePage, removeSummaries, upsertSummary } from './store';

const PAGE_LIMIT = 500;

export interface HistoryViewProps {
  settings: Settings;
  onCaptureStateChange?: (tabs: TabCaptureState[]) => void;
  onStorageChanged?: () => void;
}

export function HistoryView(props: HistoryViewProps) {
  const { settings, onCaptureStateChange, onStorageChanged } = props;

  const [summaries, setSummaries] = useState<ExchangeSummary[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState(0);

  const [filter, setFilter] = useState<HistoryFilter>(DEFAULT_HISTORY_FILTER);
  const [searchText, setSearchText] = useState('');
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchRunning, setSearchRunning] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchStats, setSearchStats] = useState<SearchStats | null>(null);
  const [searchMatchIds, setSearchMatchIds] = useState<Set<string> | null>(null);

  const [redactExport, setRedactExport] = useState<boolean>(settings.redactExportsByDefault);
  const [redactTouched, setRedactTouched] = useState(false);
  const [includeBodies, setIncludeBodies] = useState(true);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [toolbarError, setToolbarError] = useState<string | null>(null);

  const [showRecordings, setShowRecordings] = useState(false);
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [loadingRecordings, setLoadingRecordings] = useState(false);

  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const summariesRef = useRef<ExchangeSummary[]>([]);
  summariesRef.current = summaries;

  const loadingMoreRef = useRef(false);
  const workerRef = useRef<Worker | null>(null);
  const queryIdRef = useRef(0);

  const onCaptureStateChangeRef = useRef(onCaptureStateChange);
  onCaptureStateChangeRef.current = onCaptureStateChange;

  const onStorageChangedRef = useRef(onStorageChanged);
  onStorageChangedRef.current = onStorageChanged;

  useEffect(() => {
    if (!redactTouched) {
      setRedactExport(settings.redactExportsByDefault);
    }
  }, [settings.redactExportsByDefault, redactTouched]);

  const refreshRecordings = useCallback(async () => {
    setLoadingRecordings(true);
    try {
      const list = await listRecordings();
      setRecordings(list);
    } catch {
      // Ignore transient IDB errors.
    } finally {
      setLoadingRecordings(false);
    }
  }, []);

  const loadInitialPage = useCallback(async () => {
    setLoadingInitial(true);
    try {
      const page = await listExchangesPage({ limit: PAGE_LIMIT });
      setSummaries(prev => mergePage(prev, page, MAX_IN_MEMORY_SUMMARIES));
      setHasMore(page.length >= PAGE_LIMIT);
    } catch (err) {
      setToolbarError(err instanceof Error ? err.message : 'Failed to load history from IndexedDB.');
    } finally {
      setLoadingInitial(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMore) return;
    const current = summariesRef.current;
    if (current.length === 0 || current.length >= MAX_IN_MEMORY_SUMMARIES) {
      setHasMore(false);
      return;
    }
    const oldest = current[current.length - 1];
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await listExchangesPage({
        beforeStartedAt: oldest.startedAt,
        beforeId: oldest.id,
        limit: PAGE_LIMIT,
      });
      setSummaries(prev => mergePage(prev, page, MAX_IN_MEMORY_SUMMARIES));
      setHasMore(page.length >= PAGE_LIMIT && current.length + page.length < MAX_IN_MEMORY_SUMMARIES);
    } catch (err) {
      setToolbarError(err instanceof Error ? err.message : 'Failed to load older history.');
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMore]);

  useEffect(() => {
    void loadInitialPage();
    void refreshRecordings();
  }, [loadInitialPage, refreshRecordings]);

  useEffect(() => {
    const disconnect = connectHistoryPort({
      onMessage: (msg: PortMessage) => {
        switch (msg.type) {
          case 'exchange':
            setSummaries(prev => upsertSummary(prev, msg.summary, MAX_IN_MEMORY_SUMMARIES));
            if (selectedIdRef.current === msg.id) {
              setSelectedVersion(v => v + 1);
            }
            break;
          case 'exchanges-removed':
            setSummaries(prev => removeSummaries(prev, msg.ids));
            if (selectedIdRef.current && msg.ids.includes(selectedIdRef.current)) {
              setSelectedId(null);
            }
            onStorageChangedRef.current?.();
            break;
          case 'cleared':
            setSummaries([]);
            setSelectedId(null);
            setHasMore(false);
            void refreshRecordings();
            onStorageChangedRef.current?.();
            break;
          case 'capture-state':
            onCaptureStateChangeRef.current?.(msg.tabs);
            void refreshRecordings();
            break;
          case 'repeater-run':
            break;
        }
      },
    });
    return disconnect;
  }, [refreshRecordings]);

  // Terminate worker cleanly on unmount.
  useEffect(() => {
    return () => {
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
    };
  }, []);

  const ensureWorker = useCallback((): Worker => {
    if (workerRef.current) return workerRef.current;
    const worker = createSearchWorker();
    worker.addEventListener('message', (event: MessageEvent<SearchWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.queryId !== queryIdRef.current) return;
      if (msg.type === 'matches') {
        setSearchMatchIds(prev => {
          const next = new Set(prev ?? []);
          for (const id of msg.ids) next.add(id);
          return next;
        });
      } else if (msg.type === 'progress') {
        setSearchStats(msg.stats);
      } else if (msg.type === 'done') {
        setSearchStats(msg.stats);
        setSearchRunning(false);
      } else if (msg.type === 'error') {
        setSearchError(msg.error);
        setSearchRunning(false);
      }
    });
    worker.addEventListener('error', event => {
      setSearchError(event.message || 'Search worker crashed.');
      setSearchRunning(false);
    });
    workerRef.current = worker;
    return worker;
  }, []);

  const handleSearchCancel = useCallback(() => {
    const activeId = queryIdRef.current;
    if (workerRef.current && activeId > 0) {
      const req: SearchWorkerRequest = { type: 'cancel', queryId: activeId };
      workerRef.current.postMessage(req);
    }
    queryIdRef.current += 1;
    setSearchRunning(false);
  }, []);

  const handleSearchClear = useCallback(() => {
    handleSearchCancel();
    setSearchText('');
    setSearchMatchIds(null);
    setSearchStats(null);
    setSearchError(null);
  }, [handleSearchCancel]);

  const handleSearchSubmit = useCallback(() => {
    const pattern = searchText.trim();
    if (!pattern) {
      handleSearchClear();
      return;
    }
    const worker = ensureWorker();
    const prevId = queryIdRef.current;
    if (prevId > 0) {
      worker.postMessage({ type: 'cancel', queryId: prevId } satisfies SearchWorkerRequest);
    }
    const nextId = prevId + 1;
    queryIdRef.current = nextId;
    setSearchError(null);
    setSearchStats(null);
    setSearchMatchIds(new Set());
    setSearchRunning(true);

    const request: SearchWorkerRequest = {
      type: 'search',
      queryId: nextId,
      pattern,
      regex: searchRegex,
      maxBytesPerBody: settings.searchMaxBytesPerBody,
      maxTotalBytes: settings.searchMaxTotalBytes,
    };
    worker.postMessage(request);
  }, [
    ensureWorker,
    handleSearchClear,
    searchRegex,
    searchText,
    settings.searchMaxBytesPerBody,
    settings.searchMaxTotalBytes,
  ]);

  const effectiveFilter = useMemo<HistoryFilter>(
    () => ({ ...filter, searchMatchIds }),
    [filter, searchMatchIds],
  );

  const filteredRows = useMemo(
    () => filterExchanges(summaries, effectiveFilter),
    [summaries, effectiveFilter],
  );

  const handleResetFilter = useCallback(() => {
    setFilter(DEFAULT_HISTORY_FILTER);
    handleSearchClear();
  }, [handleSearchClear]);

  const handleExport = async (format: ExportFormat) => {
    if (exporting || filteredRows.length === 0) return;
    setExporting(true);
    setToolbarError(null);
    const ids = filteredRows.map(row => row.id);
    setExportStatus(`Exporting 0 / ${ids.length}...`);
    try {
      const bytes = await exportFilteredHistory({
        format,
        ids,
        redact: redactExport,
        includeBodies,
        onProgress: (done, total) => {
          if (done === total || done % 25 === 0) {
            setExportStatus(`Exporting ${done} / ${total}...`);
          }
        },
      });
      setExportStatus(`Exported ${format.toUpperCase()} (${formatBytes(bytes)})`);
      setTimeout(() => setExportStatus(null), 4000);
    } catch (err) {
      setToolbarError(err instanceof Error ? err.message : 'Export failed.');
      setExportStatus(null);
    } finally {
      setExporting(false);
    }
  };

  const handleConfirmClear = async () => {
    setClearing(true);
    setToolbarError(null);
    try {
      const res = await sendMessage('history/clear');
      if (!res.ok) {
        setToolbarError(res.error);
      } else {
        setSummaries([]);
        setSelectedId(null);
        setHasMore(false);
        setConfirmClear(false);
        void refreshRecordings();
        onStorageChanged?.();
      }
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="history-view">
      <div className="history-toolbar">
        <div className="toolbar-group">
          <span className="toolbar-count mono">
            {filteredRows.length} / {summaries.length} rows
            {loadingInitial ? ' (loading...)' : ''}
          </span>
          <button
            type="button"
            className={`btn btn-sm ${showRecordings ? 'btn-active' : ''}`}
            onClick={() => {
              const next = !showRecordings;
              setShowRecordings(next);
              if (next) void refreshRecordings();
            }}
          >
            Recordings ({recordings.length})
          </button>

          {!confirmClear ? (
            <button
              type="button"
              className="btn btn-sm btn-danger-outline"
              onClick={() => setConfirmClear(true)}
            >
              Clear history
            </button>
          ) : (
            <span className="confirm-inline">
              <span>Clear all history & bodies?</span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
              >
                {clearing ? 'Clearing...' : 'Confirm'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={clearing}
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </span>
          )}
        </div>

        <div className="toolbar-group toolbar-export">
          <label className="checkbox-inline" title="Mask Authorization, Cookie, Set-Cookie, tokens, and password fields on export">
            <input
              type="checkbox"
              checked={redactExport}
              onChange={e => {
                setRedactTouched(true);
                setRedactExport(e.target.checked);
              }}
            />
            <span>Redact secrets</span>
          </label>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={includeBodies}
              onChange={e => setIncludeBodies(e.target.checked)}
            />
            <span>Include bodies</span>
          </label>
          <button
            type="button"
            className="btn btn-sm"
            disabled={exporting || filteredRows.length === 0}
            onClick={() => void handleExport('har')}
          >
            Export HAR
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={exporting || filteredRows.length === 0}
            onClick={() => void handleExport('json')}
          >
            Export JSON
          </button>
          {exportStatus && <span className="badge badge-info">{exportStatus}</span>}
        </div>
      </div>

      {!redactExport && (
        <div className="warning-banner" role="alert">
          Warning: Redact secrets is OFF. Exported HAR/JSON files will include raw cookies, Authorization headers, tokens, and credentials.
        </div>
      )}

      {toolbarError && (
        <div className="error-banner" role="alert">
          <span>{toolbarError}</span>
          <button type="button" className="btn btn-xs" onClick={() => setToolbarError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {showRecordings && (
        <RecordingsPanel
          recordings={recordings}
          loading={loadingRecordings}
          onRefresh={() => void refreshRecordings()}
          onClose={() => setShowRecordings(false)}
        />
      )}

      <FilterBar
        filter={filter}
        onChangeFilter={setFilter}
        onResetFilter={handleResetFilter}
        searchText={searchText}
        searchRegex={searchRegex}
        searchRunning={searchRunning}
        searchError={searchError}
        searchStats={searchStats}
        searchMatchCount={searchMatchIds ? searchMatchIds.size : null}
        onSearchTextChange={setSearchText}
        onSearchRegexChange={setSearchRegex}
        onSearchSubmit={handleSearchSubmit}
        onSearchCancel={handleSearchCancel}
        onSearchClear={handleSearchClear}
      />

      <div className="history-workspace">
        <HistoryGrid
          rows={filteredRows}
          selectedId={selectedId}
          onSelect={setSelectedId}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={() => void loadMore()}
        />
        <ExchangeInspector selectedId={selectedId} selectedVersion={selectedVersion} />
      </div>
    </div>
  );
}
