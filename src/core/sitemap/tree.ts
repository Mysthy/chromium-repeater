/**
 * PURE site-map fold (Burp "Target" tree). Turns recorded exchanges into an origin -> path-segment tree with
 * per-subtree aggregates (request count, methods, status codes), built entirely from History data. No DOM,
 * chrome.* or framework globals, so it is unit-tested and reused anywhere.
 */

export interface SiteRequest {
  host: string;
  url: string;
  method: string;
  status?: number;
  inScope?: boolean;
}

export interface Endpoint {
  method: string;
  url: string;
  status?: number;
  inScope?: boolean;
}

export interface SiteNode {
  /** Stable id: origin for a host node, origin + path for a path node. */
  id: string;
  /** Display label: the origin for a host node, otherwise the single path segment with its leading slash. */
  name: string;
  kind: 'host' | 'path';
  origin: string;
  /** '' for the host node, '/a/b' for a path node. */
  path: string;
  children: SiteNode[];
  /** Requests whose URL path terminates exactly at this node. */
  endpoints: Endpoint[];
  /** Total endpoints in this subtree (this node included). */
  subtreeCount: number;
  /** Unique methods over the subtree, sorted. */
  methods: string[];
  /** Unique response statuses over the subtree, sorted ascending. */
  statuses: number[];
  /** True when any endpoint in the subtree is in scope. */
  anyInScope: boolean;
}

interface MutableNode extends SiteNode {
  children: MutableNode[];
  childByName: Map<string, MutableNode>;
}

function makeNode(id: string, name: string, kind: 'host' | 'path', origin: string, path: string): MutableNode {
  return {
    id, name, kind, origin, path,
    children: [], childByName: new Map(), endpoints: [],
    subtreeCount: 0, methods: [], statuses: [], anyInScope: false,
  };
}

/** scheme://host[:port] for a request, falling back to the bare host when the URL cannot be parsed. */
function originOf(req: SiteRequest): { origin: string; segments: string[] } {
  try {
    const url = new URL(req.url);
    const segments = url.pathname.split('/').filter(seg => seg.length > 0);
    return { origin: url.origin, segments };
  } catch {
    return { origin: req.host || '(unknown)', segments: [] };
  }
}

function finalize(node: MutableNode): void {
  const methods = new Set<string>();
  const statuses = new Set<number>();
  let count = node.endpoints.length;
  let anyInScope = false;
  for (const ep of node.endpoints) {
    methods.add(ep.method);
    if (ep.status !== undefined) statuses.add(ep.status);
    if (ep.inScope) anyInScope = true;
  }
  node.children.sort((a, b) => a.name.localeCompare(b.name));
  for (const child of node.children) {
    finalize(child);
    count += child.subtreeCount;
    for (const m of child.methods) methods.add(m);
    for (const s of child.statuses) statuses.add(s);
    if (child.anyInScope) anyInScope = true;
  }
  node.subtreeCount = count;
  node.methods = [...methods].sort();
  node.statuses = [...statuses].sort((a, b) => a - b);
  node.anyInScope = anyInScope;
}

/**
 * Builds the forest of host roots. Each request descends its origin's tree by path segment; the terminal node
 * collects it as an endpoint. Returned roots and their descendants are sorted by name for a stable render.
 */
export function buildSiteMap(requests: readonly SiteRequest[]): SiteNode[] {
  const roots = new Map<string, MutableNode>();
  for (const req of requests) {
    const { origin, segments } = originOf(req);
    let node: MutableNode | undefined = roots.get(origin);
    if (!node) { node = makeNode(origin, origin, 'host', origin, ''); roots.set(origin, node); }
    for (const segment of segments) {
      const label = '/' + segment;
      const parent: MutableNode = node;
      let child: MutableNode | undefined = parent.childByName.get(label);
      if (!child) {
        child = makeNode(origin + parent.path + label, label, 'path', origin, parent.path + label);
        parent.childByName.set(label, child);
        parent.children.push(child);
      }
      node = child;
    }
    node.endpoints.push({ method: req.method, url: req.url, status: req.status, inScope: req.inScope });
  }
  const forest = [...roots.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const root of forest) finalize(root);
  return forest;
}

/** Every endpoint in a subtree, host root first then children in order — for a node's request list. */
export function collectEndpoints(node: SiteNode): Endpoint[] {
  const out: Endpoint[] = [...node.endpoints];
  for (const child of node.children) out.push(...collectEndpoints(child));
  return out;
}
