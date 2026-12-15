// Recursive inscriptions: HTML, SVG, JavaScript, CSS and JSON content that loads other on-chain data through ord's
// whitelisted endpoints (docs.ordinals.com/inscriptions/recursion.html). Everything else is blocked by ord's
// sandbox and Content-Security-Policy, so off-chain URLs in such content will not load on an ord explorer.

/** Content types whose text may hold recursive references (ord serves the first two in a sandboxed iframe). */
export const RECURSIVE_TYPES = /^(text\/html|image\/svg\+xml|text\/javascript|application\/javascript|application\/x-javascript|text\/css|application\/json|text\/markdown)\b/i;

export interface RecursionRef {
  /** The path as written, e.g. "/content/<id>" or "/r/blockheight". */
  path: string;
  endpoint: string;
  /** The inscription the reference names, when it names one. */
  inscriptionId: string | null;
  count: number;
}

export interface Recursion {
  refs: RecursionRef[];
  /** Distinct inscriptions referenced through /content, /r/inscription, /r/metadata, /r/children, /r/parents, ... */
  inscriptions: string[];
  /** The inscription refers to its own id. */
  selfReference: boolean;
  /** http(s) URLs outside ord, which the sandbox blocks. Hosts only. */
  externalHosts: string[];
  truncated: boolean;
}

const ID = "[0-9a-f]{64}i\\d{1,6}";
const ENDPOINTS: [string, RegExp][] = [
  ["content", new RegExp(`/content/(${ID})`, "g")],
  ["undelegated-content", new RegExp(`/r/undelegated-content/(${ID})`, "g")],
  ["inscription", new RegExp(`/r/inscriptions?/(${ID})`, "g")],
  ["metadata", new RegExp(`/r/metadata/(${ID})`, "g")],
  ["children", new RegExp(`/r/children/(${ID})(?:/inscriptions)?(?:/\\d+)?`, "g")],
  ["parents", new RegExp(`/r/parents/(${ID})(?:/inscriptions)?(?:/\\d+)?`, "g")],
  ["sat", /\/r\/sat\/(\d{1,16})(?:\/at\/-?\d+(?:\/content)?|\/\d+)?/g],
  ["block", /\/r\/(?:block|blockinfo)\/([0-9a-f]{64}|\d{1,7})/g],
  ["blockhash", /\/r\/blockhash(?:\/(\d{1,7}))?\b/g],
  ["blockheight", /\/r\/blockheight\b/g],
  ["blocktime", /\/r\/blocktime\b/g],
  ["tx", /\/r\/tx\/([0-9a-f]{64})/g],
  ["utxo", /\/r\/utxo\/([0-9a-f]{64}:\d+)/g],
  ["legacy", /(?<![\w/])\/(blockheight|blockhash|blocktime)\b/g],
];

/** Finds recursive references and off-chain URLs in text content. Reads at most 4 MB of text. */
export function findRecursion(text: string, selfId: string | null): Recursion {
  const s = text.length > 4_000_000 ? text.slice(0, 4_000_000) : text;
  const byPath = new Map<string, RecursionRef>();
  for (const [endpoint, re] of ENDPOINTS) {
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      const path = m[0];
      const id = m[1] && new RegExp(`^${ID}$`).test(m[1]) ? m[1] : null;
      const r = byPath.get(path) ?? { path, endpoint, inscriptionId: id, count: 0 };
      r.count++;
      byPath.set(path, r);
    }
  }
  const all = [...byPath.values()];
  const inscriptions = [...new Set(all.map((r) => r.inscriptionId).filter((x): x is string => !!x))];
  const hosts = new Set<string>();
  for (const m of s.matchAll(/\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?/gi)) {
    const host = m[1]!.toLowerCase();
    // XML namespaces in SVG are identifiers, not fetches.
    if (/^(www\.)?w3\.org$/.test(host)) continue;
    hosts.add(host);
  }
  return {
    refs: all.slice(0, 60),
    inscriptions: inscriptions.slice(0, 200),
    selfReference: !!selfId && inscriptions.includes(selfId),
    externalHosts: [...hosts].slice(0, 20),
    truncated: all.length > 60 || inscriptions.length > 200 || s.length < text.length,
  };
}
