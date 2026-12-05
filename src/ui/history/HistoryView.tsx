import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listExchangesPage, listRecordings } from '../../shared/db';
import type { PortMessage, TabCaptureState } from '../../shared/messages';
import type { Recording } from '../../shared/model';
import type { Settings } from '../../shared/settings';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { connectHistoryPort, sendMessage } from '../lib/runtime';
import { createSearchWorker } from '../search/client';
import { compileMatcher, MAX_SEARCH_PATTERN_LENGTH } from '../search/match';
import type { SearchStats, SearchWorkerRequest, SearchWorkerResponse } from '../search/protocol';
import { ExchangeInspector } from './ExchangeInspector';
import { exportFilteredHistory, type ExportFormat } from './export';
import { DEFAULT_HISTORY_FILTER, filterExchanges, type HistoryFilter } from './filter';
import { FilterBar } from './FilterBar';
import { HistoryComparison } from './HistoryComparison';
import { HistoryGrid } from './HistoryGrid';
import { HistoryTimeline } from './HistoryTimeline';
import { WebSocketPanel } from './WebSocketPanel';
import { LiveCaptureControl } from './LiveCaptureControl';
import { RecordingsPanel } from './RecordingsPanel';
import {
  applyCleared,
  applyHeadPage,
  applyOlderPage,
  applyPortBatch,
  createHistoryStoreState,
  MAX_IN_MEMORY_SUMMARIES,
  type HistoryPortBatchEvent,
  type HistoryStoreState,
} from './store';

const PAGE_LIMIT = 500;
const PORT_BATCH_INTERVAL_MS = 50;
const SEARCH_MATCH_FLUSH_MS = 120;
const SEARCH_WATCHDOG_MS = 8_000;
const FRESH_HIGHLIGHT_MS = 1400;
const VISIBILITY_RESYNC_THROTTLE_MS = 1500;

export interface HistoryViewProps {
  settings: Settings;
  captureTabs?: readonly TabCaptureState[];
  onCaptureStateChange?: (tabs: TabCaptureState[]) => void;
  onStorageChanged?: () => void;
}

export function HistoryView(props: HistoryViewProps) {
  const { settings, captureTabs, onCaptureStateChange, onStorageChanged } = props;
  const { t } = useI18n();

  const [storeState, setStoreState] = useState<HistoryStoreState>(() => createHistoryStoreState());
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState(0);
  const [baselineId, setBaselineId] = useState<string | null>(null);
  const [comparisonId, setComparisonId] = useState<string | null>(null);

  const [streamStatus, setStreamStatus] = useState<'live' | 'reconnecting' | 'local'>(() =>
    typeof chrome !== 'undefined' && Boolean(chrome.runtime?.connect) ? 'reconnecting' : 'local',
  );
  const [livePaused, setLivePaused] = useState(false);
  const [pausedQueuedCount, setPausedQueuedCount] = useState(0);
  const [followNewest, setFollowNewest] = useState(true);
  const [freshIds, setFreshIds] = useState<Set<string>>(() => new Set());
  const [unseenNewCount, setUnseenNewCount] = useState(0);
  const [syncing, setSyncing] = useState(false);

  const [filter, setFilter] = useState<HistoryFilter>(DEFAULT_HISTORY_FILTER);
  const [searchText, setSearchText] = useState('');
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchRunning, setSearchRunning] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchStats, setSearchStats] = useState<SearchStats | null>(null);
  const [searchMatchIds, setSearchMatchIds] = useState<Set<string> | null>(null);
  const [activeSearchQueryId, setActiveSearchQueryId] = useState(0);

  const [redactExport, setRedactExport] = useState<boolean>(settings.redactExportsByDefault);
  const [redactTouched, setRedactTouched] = useState(false);
  const [includeBodies, setIncludeBodies] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [toolbarError, setToolbarError] = useState<string | null>(null);

  const [showRecordings, setShowRecordings] = useState(false);
  const [showTimeline, setShowTimeline] = useState(false);
  const [showWebSockets, setShowWebSockets] = useState(false);
  const [webSocketVersion, setWebSocketVersion] = useState(0);
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [loadingRecordings, setLoadingRecordings] = useState(false);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const storeRef = useRef<HistoryStoreState>(storeState);
  storeRef.current = storeState;

  const loadingMoreRef = useRef(false);
  const initialInFlightRef = useRef(false);
  const liveTouchedDuringResyncRef = useRef<Set<Set<string>>>(new Set());

  const pendingPortEventsRef = useRef<HistoryPortBatchEvent[]>([]);
  const pausedPortEventsRef = useRef<HistoryPortBatchEvent[]>([]);
  const livePausedRef = useRef(livePaused);
  livePausedRef.current = livePaused;
  const followNewestRef = useRef(followNewest);
  followNewestRef.current = followNewest;
  const freshTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastVisibilitySyncAtRef = useRef(0);
  const portFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const portFlushRafRef = useRef<number | null>(null);
  const lastPortFlushAtRef = useRef(0);

  const workerRef = useRef<Worker | null>(null);
  const queryIdRef = useRef(0);
  const searchRunningRef = useRef(false);
  const searchMatchesRef = useRef<Set<string>>(new Set());
  const searchMatchesDirtyRef = useRef(false);
  const searchFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchWatchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onCaptureStateChangeRef = useRef(onCaptureStateChange);
  onCaptureStateChangeRef.current = onCaptureStateChange;

  const onStorageChangedRef = useRef(onStorageChanged);
  onStorageChangedRef.current = onStorageChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (exportStatusTimerRef.current !== null) {
        clearTimeout(exportStatusTimerRef.current);
        exportStatusTimerRef.current = null;
      }
      for (const timer of freshTimersRef.current.values()) clearTimeout(timer);
      freshTimersRef.current.clear();
      if (portFlushTimerRef.current !== null) {
        clearTimeout(portFlushTimerRef.current);
        portFlushTimerRef.current = null;
      }
      if (portFlushRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(portFlushRafRef.current);
        portFlushRafRef.current = null;
      }
      if (searchFlushTimerRef.current !== null) {
        clearTimeout(searchFlushTimerRef.current);
        searchFlushTimerRef.current = null;
      }
      if (searchWatchdogTimerRef.current !== null) {
        clearTimeout(searchWatchdogTimerRef.current);
        searchWatchdogTimerRef.current = null;
      }
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!redactTouched) {
      setRedactExport(settings.redactExportsByDefault);
    }
  }, [settings.redactExportsByDefault, redactTouched]);

  const refreshRecordings = useCallback(async () => {
    setLoadingRecordings(true);
    try {
      const list = await listRecordings();
      if (mountedRef.current) {
        setRecordings(list);
      }
    } catch {
      // Ignore transient IDB errors.
    } finally {
      if (mountedRef.current) {
        setLoadingRecordings(false);
      }
    }
  }, []);

  const flushPendingPortEvents = useCallback(() => {
    if (portFlushTimerRef.current !== null) {
      clearTimeout(portFlushTimerRef.current);
      portFlushTimerRef.current = null;
    }
    if (portFlushRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(portFlushRafRef.current);
      portFlushRafRef.current = null;
    }

    const batch = pendingPortEventsRef.current;
    if (batch.length === 0) return;
    pendingPortEventsRef.current = [];
    lastPortFlushAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();

    const currentSelected = selectedIdRef.current;
    let selectedUpdated = false;
    let selectedRemoved = false;
    let clearedSeen = false;
    let storageChanged = false;
    const arrivedIds: string[] = [];

    for (const event of batch) {
      if (event.type === 'exchange') {
        arrivedIds.push(event.summary.id);
        if (currentSelected && event.summary.id === currentSelected) {
          selectedUpdated = true;
          selectedRemoved = false;
        }
      } else if (event.type === 'exchanges-removed') {
        storageChanged = true;
        setBaselineId(id => id && event.ids.includes(id) ? null : id);
        setComparisonId(id => id && event.ids.includes(id) ? null : id);
        if (currentSelected && event.ids.includes(currentSelected)) {
          selectedRemoved = true;
          selectedUpdated = false;
        }
      } else if (event.type === 'cleared') {
        storageChanged = true;
        clearedSeen = true;
        setBaselineId(null);
        setComparisonId(null);
        if (currentSelected) {
          selectedRemoved = true;
          selectedUpdated = false;
        }
      }
    }

    setStoreState(prev => {
      const next = applyPortBatch(prev, batch, MAX_IN_MEMORY_SUMMARIES);
      storeRef.current = next;
      return next;
    });

    if (arrivedIds.length > 0) {
      setFreshIds(prev => {
        const next = new Set(prev);
        for (const id of arrivedIds) next.add(id);
        return next;
      });
      for (const id of arrivedIds) {
        const prevTimer = freshTimersRef.current.get(id);
        if (prevTimer) clearTimeout(prevTimer);
        freshTimersRef.current.set(
          id,
          setTimeout(() => {
            freshTimersRef.current.delete(id);
            if (!mountedRef.current) return;
            setFreshIds(prev => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }, FRESH_HIGHLIGHT_MS),
        );
      }
      if (!followNewestRef.current) {
        setUnseenNewCount(c => c + arrivedIds.length);
      }
    }

    if (selectedRemoved) {
      setSelectedId(null);
    } else if (selectedUpdated) {
      setSelectedVersion(v => v + 1);
    }
    if (clearedSeen) {
      pausedPortEventsRef.current = [];
      setPausedQueuedCount(0);
      setUnseenNewCount(0);
      void refreshRecordings();
    }
    if (storageChanged) {
      onStorageChangedRef.current?.();
    }
  }, [refreshRecordings]);

  const schedulePortFlush = useCallback(() => {
    if (portFlushTimerRef.current !== null || portFlushRafRef.current !== null) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = now - lastPortFlushAtRef.current;

    if (elapsed >= PORT_BATCH_INTERVAL_MS && typeof requestAnimationFrame === 'function') {
      portFlushRafRef.current = requestAnimationFrame(() => {
        portFlushRafRef.current = null;
        flushPendingPortEvents();
      });
      return;
    }

    const delay = Math.max(16, PORT_BATCH_INTERVAL_MS - elapsed);
    portFlushTimerRef.current = setTimeout(() => {
      portFlushTimerRef.current = null;
      if (typeof requestAnimationFrame === 'function') {
        portFlushRafRef.current = requestAnimationFrame(() => {
          portFlushRafRef.current = null;
          flushPendingPortEvents();
        });
      } else {
        flushPendingPortEvents();
      }
    }, delay);
  }, [flushPendingPortEvents]);

  const loadInitialPage = useCallback(async () => {
    const reqGen = storeRef.current.generation;
    const reqRemovalSeq = storeRef.current.removalSeq;
    initialInFlightRef.current = true;
    setLoadingInitial(true);
    try {
      const page = await listExchangesPage({ limit: PAGE_LIMIT });
      if (!mountedRef.current) return;
      flushPendingPortEvents();
      setStoreState(prev => {
        const next = applyHeadPage(prev, page, {
          expectedGeneration: reqGen,
          sinceRemovalSeq: reqRemovalSeq,
          pageLimit: PAGE_LIMIT,
          cap: MAX_IN_MEMORY_SUMMARIES,
          preferPage: false,
        });
        storeRef.current = next;
        return next;
      });
    } catch (err) {
      if (mountedRef.current) {
        setToolbarError(err instanceof Error ? err.message : 'Failed to load history from IndexedDB.');
      }
    } finally {
      initialInFlightRef.current = false;
      if (mountedRef.current) {
        setLoadingInitial(false);
      }
    }
  }, [flushPendingPortEvents]);

  const resyncAfterReconnect = useCallback(async () => {
    flushPendingPortEvents();
    const reqGen = storeRef.current.generation;
    const reqRemovalSeq = storeRef.current.removalSeq;
    const liveTouched = new Set<string>();
    liveTouchedDuringResyncRef.current.add(liveTouched);
    try {
      const [page, captureRes] = await Promise.all([
        listExchangesPage({ limit: PAGE_LIMIT }),
        sendMessage('capture/state'),
      ]);
      if (!mountedRef.current) return;
      if (captureRes.ok) {
        onCaptureStateChangeRef.current?.(captureRes.tabs);
      }
      flushPendingPortEvents();
      setStoreState(prev => {
        const next = applyHeadPage(prev, page, {
          expectedGeneration: reqGen,
          sinceRemovalSeq: reqRemovalSeq,
          pageLimit: PAGE_LIMIT,
          cap: MAX_IN_MEMORY_SUMMARIES,
          preferPage: true,
          preserveExistingIds: liveTouched,
        });
        storeRef.current = next;
        return next;
      });
      if (selectedIdRef.current && page.some(row => row.id === selectedIdRef.current)) {
        setSelectedVersion(v => v + 1);
      }
      void refreshRecordings();
    } catch {
      // Ignore transient reconnect resync errors.
    } finally {
      liveTouchedDuringResyncRef.current.delete(liveTouched);
    }
  }, [flushPendingPortEvents, refreshRecordings]);

  const loadMore = useCallback(async () => {
    const snapshot = storeRef.current;
    if (loadingMoreRef.current || !snapshot.hasMore) return;
    if (snapshot.items.length >= MAX_IN_MEMORY_SUMMARIES) {
      setStoreState(prev => (prev.hasMore ? { ...prev, hasMore: false } : prev));
      return;
    }
    const cursor = snapshot.oldestPaged;
    if (!cursor) {
      // No DB cursor yet (initial head load was discarded or has not landed): run a head load instead.
      if (initialInFlightRef.current) return;
      loadingMoreRef.current = true;
      try {
        await loadInitialPage();
      } finally {
        loadingMoreRef.current = false;
      }
      return;
    }

    const reqGen = snapshot.generation;
    const reqRemovalSeq = snapshot.removalSeq;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await listExchangesPage({
        beforeStartedAt: cursor.startedAt,
        beforeId: cursor.id,
        limit: PAGE_LIMIT,
      });
      if (!mountedRef.current) return;
      setStoreState(prev => {
        const next = applyOlderPage(prev, page, {
          expectedGeneration: reqGen,
          sinceRemovalSeq: reqRemovalSeq,
          pageLimit: PAGE_LIMIT,
          cap: MAX_IN_MEMORY_SUMMARIES,
        });
        storeRef.current = next;
        return next;
      });
    } catch (err) {
      if (mountedRef.current) {
        setToolbarError(err instanceof Error ? err.message : 'Failed to load older history.');
      }
    } finally {
      loadingMoreRef.current = false;
      if (mountedRef.current) {
        setLoadingMore(false);
      }
    }
  }, [loadInitialPage]);

  useEffect(() => {
    void loadInitialPage();
    void refreshRecordings();
  }, [loadInitialPage, refreshRecordings]);

  useEffect(() => {
    const disconnect = connectHistoryPort({
      onConnect: () => {
        if (mountedRef.current) setStreamStatus('live');
      },
      onDisconnect: () => {
        if (mountedRef.current) setStreamStatus('reconnecting');
      },
      onReconnect: () => {
        setWebSocketVersion(version => version + 1);
        void resyncAfterReconnect();
      },
      onMessage: (msg: PortMessage) => {
        switch (msg.type) {
          case 'exchange':
            for (const set of liveTouchedDuringResyncRef.current) {
              set.add(msg.id);
            }
            if (livePausedRef.current) {
              pausedPortEventsRef.current.push({ type: 'exchange', summary: msg.summary });
              setPausedQueuedCount(pausedPortEventsRef.current.length);
            } else {
              pendingPortEventsRef.current.push({ type: 'exchange', summary: msg.summary });
              schedulePortFlush();
            }
            break;
          case 'exchanges-removed':
            pendingPortEventsRef.current.push({ type: 'exchanges-removed', ids: msg.ids });
            // Flush immediately so tombstones are recorded before any in-flight page resolves.
            flushPendingPortEvents();
            break;
          case 'cleared':
            pausedPortEventsRef.current = [];
            setPausedQueuedCount(0);
            pendingPortEventsRef.current.push({ type: 'cleared' });
            flushPendingPortEvents();
            break;
          case 'websocket-changed':
            setWebSocketVersion(version => version + 1);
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
  }, [flushPendingPortEvents, refreshRecordings, resyncAfterReconnect, schedulePortFlush]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastVisibilitySyncAtRef.current < VISIBILITY_RESYNC_THROTTLE_MS) return;
      lastVisibilitySyncAtRef.current = now;
      void resyncAfterReconnect();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [resyncAfterReconnect]);

  const handleToggleLivePause = () => {
    if (livePausedRef.current) {
      setLivePaused(false);
      if (pausedPortEventsRef.current.length > 0) {
        pendingPortEventsRef.current.push(...pausedPortEventsRef.current);
        pausedPortEventsRef.current = [];
        setPausedQueuedCount(0);
        flushPendingPortEvents();
      }
    } else {
      setLivePaused(true);
    }
  };

  const handleManualSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await resyncAfterReconnect();
    } finally {
      if (mountedRef.current) setSyncing(false);
    }
  };

  const clearSearchTimers = useCallback(() => {
    if (searchFlushTimerRef.current !== null) {
      clearTimeout(searchFlushTimerRef.current);
      searchFlushTimerRef.current = null;
    }
    if (searchWatchdogTimerRef.current !== null) {
      clearTimeout(searchWatchdogTimerRef.current);
      searchWatchdogTimerRef.current = null;
    }
  }, []);

  const flushSearchMatches = useCallback((force = false) => {
    if (searchFlushTimerRef.current !== null) {
      clearTimeout(searchFlushTimerRef.current);
      searchFlushTimerRef.current = null;
    }
    if (!force && !searchMatchesDirtyRef.current) return;
    searchMatchesDirtyRef.current = false;
    setSearchMatchIds(new Set(searchMatchesRef.current));
  }, []);

  const scheduleSearchMatchFlush = useCallback(() => {
    if (searchFlushTimerRef.current !== null) return;
    searchFlushTimerRef.current = setTimeout(() => {
      searchFlushTimerRef.current = null;
      flushSearchMatches(false);
    }, SEARCH_MATCH_FLUSH_MS);
  }, [flushSearchMatches]);

  const terminateSearchWorker = useCallback(() => {
    clearSearchTimers();
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
  }, [clearSearchTimers]);

  const armSearchWatchdog = useCallback((expectedQueryId: number) => {
    if (searchWatchdogTimerRef.current !== null) {
      clearTimeout(searchWatchdogTimerRef.current);
    }
    searchWatchdogTimerRef.current = setTimeout(() => {
      searchWatchdogTimerRef.current = null;
      if (queryIdRef.current !== expectedQueryId || !searchRunningRef.current) return;
      terminateSearchWorker();
      queryIdRef.current += 1;
      searchRunningRef.current = false;
      if (mountedRef.current) {
        flushSearchMatches(false);
        setSearchRunning(false);
        setSearchError('Search timed out (pattern may be too complex or backtracking).');
      }
    }, SEARCH_WATCHDOG_MS);
  }, [flushSearchMatches, terminateSearchWorker]);

  const ensureWorker = useCallback((): Worker => {
    if (workerRef.current) return workerRef.current;
    const worker = createSearchWorker();
    worker.addEventListener('message', (event: MessageEvent<SearchWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.queryId !== queryIdRef.current) return;
      if (msg.type === 'matches') {
        armSearchWatchdog(msg.queryId);
        const acc = searchMatchesRef.current;
        for (const id of msg.ids) acc.add(id);
        searchMatchesDirtyRef.current = true;
        scheduleSearchMatchFlush();
      } else if (msg.type === 'progress') {
        armSearchWatchdog(msg.queryId);
        setSearchStats(msg.stats);
      } else if (msg.type === 'done') {
        clearSearchTimers();
        searchRunningRef.current = false;
        flushSearchMatches(true);
        setSearchStats(msg.stats);
        setSearchRunning(false);
      } else if (msg.type === 'error') {
        clearSearchTimers();
        searchRunningRef.current = false;
        setSearchError(msg.error);
        setSearchRunning(false);
      }
    });
    worker.addEventListener('error', event => {
      terminateSearchWorker();
      searchRunningRef.current = false;
      if (mountedRef.current) {
        setSearchError(event.message || 'Search worker crashed.');
        setSearchRunning(false);
      }
    });
    workerRef.current = worker;
    return worker;
  }, [armSearchWatchdog, clearSearchTimers, flushSearchMatches, scheduleSearchMatchFlush, terminateSearchWorker]);

  const handleSearchCancel = useCallback(() => {
    const wasRunning = searchRunningRef.current;
    queryIdRef.current += 1;
    searchRunningRef.current = false;
    // Always terminate a running worker so a catastrophic regex cannot block cancellation.
    if (wasRunning && workerRef.current) {
      terminateSearchWorker();
    } else {
      clearSearchTimers();
    }
    setSearchRunning(false);
  }, [clearSearchTimers, terminateSearchWorker]);

  const handleSearchClear = useCallback(() => {
    handleSearchCancel();
    searchMatchesRef.current = new Set();
    searchMatchesDirtyRef.current = false;
    setSearchText('');
    setSearchMatchIds(null);
    setSearchStats(null);
    setSearchError(null);
    setActiveSearchQueryId(0);
  }, [handleSearchCancel]);

  const handleSearchSubmit = useCallback(() => {
    const pattern = searchText.trim();
    if (!pattern) {
      handleSearchClear();
      return;
    }
    if (pattern.length > MAX_SEARCH_PATTERN_LENGTH) {
      handleSearchCancel();
      setSearchError(`Search pattern is too long (max ${MAX_SEARCH_PATTERN_LENGTH} characters).`);
      return;
    }
    const validation = compileMatcher({ pattern, regex: searchRegex, caseSensitive: false });
    if (!validation.ok) {
      handleSearchCancel();
      setSearchError(validation.error);
      return;
    }

    // If a search is already running, terminate and recreate the worker so a blocked regex cannot stall the new query.
    if (searchRunningRef.current && workerRef.current) {
      terminateSearchWorker();
    } else {
      clearSearchTimers();
    }

    const worker = ensureWorker();
    const nextId = queryIdRef.current + 1;
    queryIdRef.current = nextId;
    searchMatchesRef.current = new Set();
    searchMatchesDirtyRef.current = false;
    searchRunningRef.current = true;
    setActiveSearchQueryId(nextId);
    setSearchError(null);
    setSearchStats(null);
    setSearchMatchIds(new Set());
    setSearchRunning(true);
    armSearchWatchdog(nextId);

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
    armSearchWatchdog,
    clearSearchTimers,
    ensureWorker,
    handleSearchCancel,
    handleSearchClear,
    searchRegex,
    searchText,
    settings.searchMaxBytesPerBody,
    settings.searchMaxTotalBytes,
    terminateSearchWorker,
  ]);

  const effectiveFilter = useMemo<HistoryFilter>(
    () => ({ ...filter, searchMatchIds }),
    [filter, searchMatchIds],
  );

  const summaries = storeState.items;
  const hasMore = storeState.hasMore;
  const selectedIndex = selectedId === null ? undefined : storeState.indexById.get(selectedId);
  const comparableId = selectedIndex !== undefined && summaries[selectedIndex].kind === 'exchange' ? selectedId : null;

  const filteredRows = useMemo(
    () => filterExchanges(summaries, effectiveFilter),
    [summaries, effectiveFilter],
  );

  const searchLoadedMatchCount = useMemo(() => {
    if (searchMatchIds === null) return null;
    if (searchMatchIds.size === 0 || summaries.length === 0) return 0;
    let count = 0;
    if (searchMatchIds.size <= storeState.indexById.size) {
      for (const id of searchMatchIds) {
        if (storeState.indexById.has(id)) count += 1;
      }
    } else {
      for (const row of summaries) {
        if (searchMatchIds.has(row.id)) count += 1;
      }
    }
    return count;
  }, [searchMatchIds, storeState.indexById, summaries]);

  const filterKey = useMemo(
    () => JSON.stringify([
      filter.inScopeOnly,
      filter.hostContains.trim().toLowerCase(),
      filter.methods,
      filter.statusClasses,
      filter.mimeCategories,
      filter.sources,
      filter.flags,
      activeSearchQueryId,
      searchMatchIds !== null,
    ]),
    [filter, activeSearchQueryId, searchMatchIds],
  );

  const handleLoadMore = useCallback(() => {
    void loadMore();
  }, [loadMore]);

  const handleResetFilter = useCallback(() => {
    setFilter(DEFAULT_HISTORY_FILTER);
    handleSearchClear();
  }, [handleSearchClear]);

  const handleExport = async (format: ExportFormat) => {
    if (exporting || filteredRows.length === 0) return;
    if (exportStatusTimerRef.current !== null) {
      clearTimeout(exportStatusTimerRef.current);
      exportStatusTimerRef.current = null;
    }
    setExporting(true);
    setToolbarError(null);
    const ids = filteredRows.map(row => row.id);
    setExportStatus(t('history.toolbar.exportProgress', { done: 0, total: ids.length }));
    try {
      const bytes = await exportFilteredHistory({
        format,
        ids,
        redact: redactExport,
        includeBodies,
        onProgress: (done, total) => {
          if (mountedRef.current && (done === total || done % 25 === 0)) {
            setExportStatus(t('history.toolbar.exportProgress', { done, total }));
          }
        },
      });
      if (!mountedRef.current) return;
      setExportStatus(t('history.toolbar.exportDone', { format: format.toUpperCase(), size: formatBytes(bytes) }));
      exportStatusTimerRef.current = setTimeout(() => {
        exportStatusTimerRef.current = null;
        if (mountedRef.current) {
          setExportStatus(null);
        }
      }, 4000);
    } catch (err) {
      if (mountedRef.current) {
        setToolbarError(err instanceof Error ? err.message : t('history.toolbar.exportFailed'));
        setExportStatus(null);
      }
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  const handleConfirmClear = async () => {
    setClearing(true);
    setToolbarError(null);
    try {
      const res = await sendMessage('history/clear');
      if (!mountedRef.current) return;
      if (!res.ok) {
        setToolbarError(res.error);
      } else {
        pendingPortEventsRef.current = [];
        setStoreState(prev => {
          const next = applyCleared(prev);
          storeRef.current = next;
          return next;
        });
        setSelectedId(null);
        setBaselineId(null);
        setComparisonId(null);
        setConfirmClear(false);
        void refreshRecordings();
        onStorageChanged?.();
      }
    } finally {
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  };

  return (
    <div className="history-view">
      <div className="history-toolbar">
        <div className="toolbar-group">
          {streamStatus === 'local' ? (
            <span className="status-pill status-pill-idle">
              <span className="status-dot" />
              <span>{t('history.live.local')}</span>
            </span>
          ) : (
            <button
              type="button"
              className={`live-btn ${livePaused ? 'is-paused' : streamStatus === 'live' ? 'is-online' : 'is-reconnecting'}`}
              title={
                livePaused
                  ? t('history.live.resumeTitle', { count: pausedQueuedCount })
                  : t('history.live.pauseTitle')
              }
              onClick={handleToggleLivePause}
            >
              <span className="live-dot" />
              <span>
                {livePaused
                  ? pausedQueuedCount > 0
                    ? t('history.live.pausedQueued', { count: pausedQueuedCount })
                    : t('history.live.paused')
                  : streamStatus === 'live'
                    ? t('history.live.online')
                    : t('history.live.reconnecting')}
              </span>
            </button>
          )}
          <label className="checkbox-inline" title={t('history.live.followTitle')}>
            <input
              type="checkbox"
              checked={followNewest}
              onChange={e => {
                setFollowNewest(e.target.checked);
                if (e.target.checked) setUnseenNewCount(0);
              }}
            />
            <span>{t('history.live.follow')}</span>
          </label>
          <button
            type="button"
            className="btn btn-sm"
            disabled={syncing}
            onClick={() => void handleManualSync()}
          >
            {t('history.live.refresh')}
          </button>
          <LiveCaptureControl captureTabs={captureTabs} onCaptureStateChange={onCaptureStateChange} />
          <button type="button" className="btn btn-sm" aria-pressed={showTimeline && !showWebSockets}
            onClick={() => {
              if (showWebSockets) {
                setShowWebSockets(false);
                setShowTimeline(true);
              } else setShowTimeline(value => !value);
            }}>
            {t('timeline.title')}
          </button>
          <button type="button" className="btn btn-sm" aria-pressed={showWebSockets}
            onClick={() => setShowWebSockets(value => !value)}>
            {t('ws.title')}
          </button>
          <span className="toolbar-count mono">
            {t('history.toolbar.rows', { filtered: filteredRows.length, total: summaries.length })}
            {loadingInitial ? t('history.toolbar.loading') : ''}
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
            {t('history.toolbar.recordings', { count: recordings.length })}
          </button>

          {!confirmClear ? (
            <button
              type="button"
              className="btn btn-sm btn-danger-outline"
              onClick={() => setConfirmClear(true)}
            >
              {t('history.toolbar.clear')}
            </button>
          ) : (
            <span className="confirm-inline">
              <span>{t('history.toolbar.clearConfirm')}</span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
              >
                {clearing ? t('history.toolbar.clearing') : t('common.confirm')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={clearing}
                onClick={() => setConfirmClear(false)}
              >
                {t('common.cancel')}
              </button>
            </span>
          )}
        </div>

        <div className="toolbar-group toolbar-export">
          <label className="checkbox-inline" title={t('history.toolbar.redactTitle')}>
            <input
              type="checkbox"
              checked={redactExport}
              onChange={e => {
                setRedactTouched(true);
                setRedactExport(e.target.checked);
              }}
            />
            <span>{t('history.toolbar.redact')}</span>
          </label>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={includeBodies}
              onChange={e => setIncludeBodies(e.target.checked)}
            />
            <span>{t('history.toolbar.includeBodies')}</span>
          </label>
          <button
            type="button"
            className="btn btn-sm"
            disabled={exporting || filteredRows.length === 0}
            onClick={() => void handleExport('har')}
          >
            {t('history.toolbar.exportHar')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={exporting || filteredRows.length === 0}
            onClick={() => void handleExport('json')}
          >
            {t('history.toolbar.exportJson')}
          </button>
          {exportStatus && <span className="badge badge-info">{exportStatus}</span>}
        </div>
      </div>

      {!redactExport && (
        <div className="warning-banner" role="alert">
          {t('history.toolbar.redactOffWarn')}
        </div>
      )}

      {toolbarError && (
        <div className="error-banner" role="alert">
          <span>{toolbarError}</span>
          <button type="button" className="btn btn-xs" onClick={() => setToolbarError(null)}>
            {t('common.dismiss')}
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

      {!showWebSockets && <FilterBar
        filter={filter}
        onChangeFilter={setFilter}
        onResetFilter={handleResetFilter}
        searchText={searchText}
        searchRegex={searchRegex}
        searchRunning={searchRunning}
        searchError={searchError}
        searchStats={searchStats}
        searchMatchCount={searchMatchIds ? searchMatchIds.size : null}
        searchLoadedMatchCount={searchLoadedMatchCount}
        onSearchTextChange={setSearchText}
        onSearchRegexChange={setSearchRegex}
        onSearchSubmit={handleSearchSubmit}
        onSearchCancel={handleSearchCancel}
        onSearchClear={handleSearchClear}
      />}

      {showWebSockets ? (
        <WebSocketPanel key={storeState.generation} version={webSocketVersion} onClose={() => setShowWebSockets(false)} />
      ) : <div className="history-workspace">
        {showTimeline ? (
          <HistoryTimeline key={filterKey} rows={filteredRows} selectedId={selectedId} onSelect={setSelectedId}
            hasMore={hasMore} loadingMore={loadingMore} onLoadMore={() => void handleLoadMore()} />
        ) : <HistoryGrid
          rows={filteredRows}
          selectedId={selectedId}
          onSelect={setSelectedId}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={handleLoadMore}
          filterKey={filterKey}
          freshIds={freshIds}
          followNewest={followNewest}
          unseenNewCount={unseenNewCount}
          onJumpNewest={() => setUnseenNewCount(0)}
        />}
        <div className="history-compare-controls">
          <button
            type="button" className="btn btn-sm"
            disabled={!comparableId || comparableId === baselineId}
            onClick={() => {
              setBaselineId(comparableId);
              setComparisonId(null);
            }}
          >
            {t('history.compare.pin')}
          </button>
          {baselineId && (
            <>
              <button
                type="button" className="btn btn-sm btn-primary"
                disabled={!comparableId || comparableId === baselineId}
                onClick={() => setComparisonId(comparableId)}
              >
                {t('history.compare.compare')}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => {
                setBaselineId(null);
                setComparisonId(null);
              }}>
                {t('history.compare.clear')}
              </button>
              <span className="muted" role="status">{t('history.compare.pinned')}</span>
            </>
          )}
        </div>
        {baselineId && comparisonId ? (
          <HistoryComparison
            key={JSON.stringify([baselineId, comparisonId])}
            leftId={baselineId}
            rightId={comparisonId}
            onClose={() => setComparisonId(null)}
          />
        ) : (
          <ExchangeInspector selectedId={selectedId} selectedVersion={selectedVersion} />
        )}
      </div>}
    </div>
  );
}
