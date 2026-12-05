M10 SPEC - Intruder (automated request sets). Builds on M1-M4 contracts and the vNext base (DB v1).

GOAL
Turn one marked request into many, send them through the existing BrowserTransport one at a time with a
throttle, grep each response, and show the results in an Intruder tab next to History / Repeater. A Burp-style
Intruder for authorized testing; data stays local. No new network capability: it reuses the Repeater transport,
so every send obeys the same lint/plan/DNR/permission rules a single Repeater send does.

WHAT EXISTS ALREADY (uncommitted working tree, src/core/intruder/, PURE, tested)
- markers.ts  - parse/insert the section-sign (§) position markers; autoRanges heuristic.
- payloads.ts - PayloadSet (exact count + lazy values): listSet, textLinesSet, nullSet, numberSet, bruteForceSet;
  MAX_SET_COUNT = 100_000_000.
- processing.ts - applyRules(payload, rules) -> string | null (null = skip-if dropped it); encode/decode; hashPayload (async, NOT used here).
- attack.ts   - AttackType (sniper|battering-ram|pitchfork|cluster-bomb), attackSize, assignments (lazy), buildRequest, setsNeeded.
- extract.ts  - runGrepMatch (boolean columns) / runGrepExtract (string columns) over already-decoded text.
These stay pure (no chrome.*, no I/O). M10 adds the serializable config, the engine that ties them together, the
transport reuse, persistence, messages and the UI.

ADD - core (pure, unit-tested)
- src/core/intruder/config.ts
  - PayloadSetSpec (serializable): {kind:'list';items} | {kind:'text';text} | {kind:'null';n}
    | {kind:'numbers';spec:NumberSpec} | {kind:'brute';spec:BruteForceSpec}.
  - buildSet(spec): PayloadSet. Unknown/invalid -> empty set (count 0).
  - PayloadSetConfig = { spec: PayloadSetSpec; rules: ProcessingRule[] }.
  - AttackConfig = { marked: MarkedRequest; type: AttackType; sets: PayloadSetConfig[] }.
  - toPlan(config): AttackPlan (raw values, for attackSize/totals).
- src/core/intruder/engine.ts
  - generate(config, skipToken): Generator<{ index; payloads: string[]; processed: string[]; skip: boolean }>.
    Runs two parallel assignments() iterations over identical plans - one with raw set values (for display
    payloads), one whose set values() yield applyRules(v,rules) with null mapped to skipToken (for the wire).
    skip = processed.some(p === skipToken). Zipping is sound because both plans have identical counts/order.
    skipToken is a per-run crypto.randomUUID() so it can never collide with a real payload.
  - renderRaw(marked, processed): string = buildRequest(marked, processed) (only for non-skip items).
  attackSize() stays the authority for totals (counts include would-be-skipped requests, like Burp).

ADD - shared contracts
- model.ts
  - IntruderAttackStatus = 'running' | 'paused' | 'completed' | 'stopped' | 'failed'.
  - GrepMatchRule / GrepExtractRule re-exported shape already in core/intruder/extract.ts; store the rule arrays on the attack.
  - IntruderAttack { id; createdAt; title; type; target: RepeaterTarget; markedRaw (string with §);
      total; capped; status; done; sent; skipped; errors; throttleMs; grepMatch: GrepMatchRule[];
      grepExtract: GrepExtractRule[]; endedAt?; error? }.
  - IntruderResult { id; attackId; index; payloads: string[]; status: 'completed'|'failed'|'blocked'|'skipped';
      httpStatus?; statusText?; length?; timeMs?; grepMatch?: Record<string,boolean>;
      grepExtract?: Record<string,string|null>; error?;
      preview?: { headers: Header[]; bodyText: string; bodyTruncated: boolean } }.
    preview body text is capped at min(settings.searchMaxBytesPerBody, INTRUDER_PREVIEW_CAP=64KiB) chars; grep runs on that capped text.
- db.ts  - DB_VERSION 1 -> 2. Migration v2 adds two stores (idempotent against an existing v1):
    intruderAttacks { keyPath:id; index by-createdAt } ; intruderResults { keyPath:id; index by-attack (attackId), compound ordering by index via id = `${attackId}:${index padded}` }.
    Helpers: listIntruderAttacks, getIntruderAttack, listIntruderResults(attackId), deleteIntruderAttack (attack + its results in one tx).
    NOTE: PR#1 (feat/history-vnext) also defines a DB v2 for WebSocket/structure. These collide; whichever lands
    first, the other rebases its migration onto v3. Recorded here, not resolved now.
- messages.ts - PortMessage additions:
    { type:'intruder-progress'; attackId; status; done; sent; skipped; errors; total }
    { type:'intruder-result'; attackId; result: IntruderResult }   (one per finished item; Intruder throttles, so volume is low)
  RequestMap additions (all validated by isRuntimeRequest):
    'intruder/start'  -> { attack: StartIntruderRequest } => { attackId }
    'intruder/pause'  -> { attackId } => {}
    'intruder/resume' -> { attackId } => {}
    'intruder/stop'   -> { attackId } => {}
    'intruder/delete' -> { attackId } => {}
  StartIntruderRequest carries title, target (validated like repeater/send), markedRaw, type, sets (specs+rules),
  grepMatch, grepExtract, throttleMs. The SW re-parses markedRaw and rebuilds sets from specs; nothing trusts a client-sent count.

ADD - background (service worker, risky)
- Refactor RepeaterService (service.ts) to expose the transport without persisting a RepeaterRun:
    public async planSendRequest(req): Promise<SendPlan>   (wrap the existing private plan())
    public async runPlan(plan: OkPlan): Promise<{ outcome: Outcome; startedAt; endedAt }>  (extract from execute())
  export the Outcome type. send() keeps its exact behaviour (plan -> addRun pending -> runPlan -> persist).
  The (method,url) mutex, DNR sweep gate, keepalive and host-permission checks are unchanged and now shared.
- src/background/intruder/service.ts - IntruderService
  - deps: { repeater: RepeaterService; getSettings; broadcast; }.
  - start(req): validate (target host, parse markedRaw, sets non-empty, attackSize>0). Refuse > MAX_ATTACK_REQUESTS
    (50_000) with a blockReason-style failure (the whole attack is 'failed' with error, never silently truncated
    mid-run; totals above that are the user's signal to narrow the set). Persist IntruderAttack (status 'running'),
    return attackId, then dispatch the loop (fire-and-forget, tracked for idle()).
  - loop (sequential, concurrency 1): for each generate() item, honour pause (await a resume signal) and stop
    (break). skip -> store a 'skipped' result + broadcast. else build raw, planSendRequest + runPlan; map Outcome
    to IntruderResult (status, httpStatus, statusText, length = response.body?.length, timeMs, preview from a
    capped utf8Decode of the body, grepMatch/grepExtract over the capped text). store + broadcast. Then await
    throttleMs. Keepalive: IntruderService runs its own keepalive while a loop is active (repeater's keepalive is
    tied to its own inFlight set, which these sends bypass).
  - pause/resume/stop/delete controllers keyed by attackId. stop finalizes status 'stopped'; natural end
    'completed'; an unexpected throw 'failed'. Terminal status is persisted and broadcast.
  - recovery: on boot, any IntruderAttack left 'running'/'paused' is marked 'stopped' with
    error 'Service worker restarted during attack; not resumed' (boot hook, mirrors recoverPendingRuns).
- index.ts - construct IntruderService, add the five handlers, add boot recovery hook, route the new messages.
  intruder/start returns { ok:false, error } when declarativeNetRequest is missing (same guard as repeater/send).

ADD - UI (src/ui/intruder/, non-risky; keep each file <= 250 pure LOC, React.lazy like Repeater/Settings)
- IntruderPanel.tsx - left config / right results, mirrors RepeaterPanel layout and tokens.css.
  - Base request: "Send to Intruder" from a Repeater tab (reuse onOpenRepeaterTab-style event) or paste raw
    (reuse PasteDialog) or type. Target fields reuse repeater TargetFields pattern.
  - Positions: a §-aware editor (reuse RequestEditor read of raw) with "Auto" (autoRanges+insertMarkers),
    "Add §" around the selection, "Clear §". Show position count.
  - Attack type select; setsNeeded(type, positions) drives how many payload-set editors show.
  - Payload set editor: kind select (list via textarea one-per-line = text; numbers; null; brute) + optional
    processing-rule list (prefix/suffix/match-replace/substring/reverse/case/encode/decode/skip-if, add/remove/reorder).
  - Grep: match-rule list and extract-rule list (each row id auto from pattern) -> result columns.
  - Controls: Start / Pause / Resume / Stop / Delete; total count with capped warning; progress bar (done/total).
  - Results table (TanStack-free simple virtual or plain; follow RunsList): #, payload(s), status, httpStatus,
    length, timeMs, one column per grep rule. Row select -> ResponseView preview (reuse) from result.preview.
- useIntruder.ts + intruderSync.ts - stream attacks/results from IndexedDB, mirroring useRuns/RunsSync against the
  new intruder-progress / intruder-result port messages (whole-list read on enter/reconnect; per-item merge otherwise).
- App.tsx - add 'intruder' to AppView, a nav tab + icon (new IntruderIcon in Icons.tsx), mount IntruderPanel.
- i18n - intruder.en.ts / intruder.ru.ts, wired into i18n/index.tsx MESSAGES; EN + RU complete. <=250 pure LOC each.
- styles - reuse tokens.css; add intruder.css for the results grid, following repeater.css / HistoryGrid conventions.

ACCEPTANCE
- Unit: config (buildSet per kind, invalid->empty), engine (sniper/battering/pitchfork/cluster: correct raw+processed
  payloads, skip via skip-if maps to skipToken and skip=true, counts match attackSize), grep columns over preview text.
- Service (fake transport, like service.test.ts): a 5-payload sniper sends 5 times in order; pause stops dispatch and
  resume continues; stop finalizes 'stopped' and sends no more; a blocked plan yields a 'blocked' result and the loop
  continues; throttle delay is awaited between sends; recovery marks a left-over running attack 'stopped'.
- Messages: isRuntimeRequest accepts/rejects each intruder route (bad target, missing fields, bad throttle).
- DB: open on an existing v1 database upgrades to v2 and keeps HTTP + Repeater data; intruder stores work; delete
  removes an attack and all its results.
- typecheck exit 0, full test suite green, build + zip succeed.
- Manual (Chrome 125+, echo-server): mark a query/body position, run a small list against /echo, watch rows stream,
  grep a known token, pause/resume/stop, inspect a row's response, confirm one-at-a-time sending and that a blocked
  request (e.g. forbidden header) is reported, not silently dropped. Record result in the project card.

BOUNDARIES
- One attack sends one request at a time (community-Burp behaviour); no parallelism, no auto-retry of a send.
- No native host, no raw-socket control: everything the Repeater transport cannot send (CL mismatch, forbidden
  method for a header override, etc.) blocks that item with the same explanation Repeater gives.
- Response bodies are not stored per result beyond the capped preview; grep runs on the capped text only.
