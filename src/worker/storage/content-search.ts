import { requireDataBucket } from "./r2";
import { getBin, listBins, type BinRecord } from "./bins";
import { isExpired } from "./bin-state";

export type ContentMatch = {
  binId: string;
  name: string;
  path: string;
  matchType: "key" | "value";
  snippet: string;
};

export type ContentSearchResult = {
  items: ContentMatch[];
  total: number;
  truncated?: boolean;
};

const MAX_BINS_SCANNED = 100;
const MAX_READ_BYTES = 20 * 1024 * 1024; // 20 MiB
const MAX_DEPTH = 64;
const MAX_NODES_PER_BIN = 10000;
const MAX_MATCHES = 500;

/** RFC 6901: "~" and "/" inside a token must be escaped as "~0" and "~1". */
function escapeJsonPointerToken(value: string) {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

export async function searchJsonContent(
  env: Env,
  query: string,
  mode: "keys" | "all" = "all",
  authorize?: (bin: { id: string; collectionId: string | null }) => boolean,
): Promise<ContentSearchResult> {
  const q = query.trim().toLowerCase();
  if (!q) return { items: [], total: 0 };

  const allBins = await listBins(env);
  const eligibleBins = allBins.filter(
    (b) =>
      b.contentSearchMode &&
      b.contentSearchMode !== "off" &&
      (mode === "keys" || b.contentSearchMode === "all" || b.contentSearchMode === "keys") &&
      !isExpired(b, Date.now()) &&
      !b.deletedAt &&
      // Authorized candidates only (F19): out-of-scope bins neither consume the
      // scan/byte budgets nor leak snippets; collection grants pass because the
      // full metadata (including collectionId) is checked here, not just ids.
      !(authorize && !authorize({ id: b.id, collectionId: b.collectionId ?? null })),
  );

  if (eligibleBins.length > MAX_BINS_SCANNED) {
    throw new Error("content_search_limit_exceeded");
  }

  // Reserve the read budget from canonical metadata sizes BEFORE any value
  // body is fetched: oversized corpora must be rejected without first paying
  // for full reads of a whole concurrency chunk.
  const totalBytes = eligibleBins.reduce((sum, b) => sum + b.size, 0);
  if (totalBytes > MAX_READ_BYTES) {
    throw new Error("content_search_limit_exceeded");
  }

  const matches: ContentMatch[] = [];
  let truncated = false;

  // Limit concurrency to 8
  const concurrency = 8;
  for (let i = 0; i < eligibleBins.length && !truncated; i += concurrency) {
    const chunk = eligibleBins.slice(i, i + concurrency);
    const records = await Promise.all(chunk.map((b) => getBin(env, b.id)));

    for (const record of records) {
      if (truncated) break;
      // Truthy checks would skip legal scalar roots like false / 0 / "".
      if (!record) continue;

      const effectiveMode =
        mode === "keys" || record.meta.contentSearchMode === "keys" ? "keys" : "all";

      let nodeCount = 0;

      function traverse(val: unknown, currentPath: string, depth: number) {
        if (truncated || depth > MAX_DEPTH) return;
        nodeCount++;
        if (nodeCount > MAX_NODES_PER_BIN) {
          throw new Error("content_search_limit_exceeded");
        }

        if (val === null || val === undefined) return;

        if (typeof val === "object") {
          if (Array.isArray(val)) {
            for (let idx = 0; idx < val.length; idx++) {
              if (truncated) return;
              traverse(val[idx], `${currentPath}/${idx}`, depth + 1);
            }
          } else {
            for (const [k, v] of Object.entries(val)) {
              if (truncated) return;
              const nextPath = `${currentPath}/${escapeJsonPointerToken(k)}`;
              // Check object key
              if (k.toLowerCase().includes(q)) {
                if (matches.length >= MAX_MATCHES) { truncated = true; return; }
                matches.push({
                  binId: record!.meta.id,
                  name: record!.meta.name,
                  path: nextPath,
                  matchType: "key",
                  snippet: k.slice(0, 120),
                });
              }
              traverse(v, nextPath, depth + 1);
            }
          }
        } else if (effectiveMode === "all") {
          // Check scalar value
          const str = String(val);
          if (str.toLowerCase().includes(q)) {
            if (matches.length >= MAX_MATCHES) { truncated = true; return; }
            matches.push({
              binId: record!.meta.id,
              name: record!.meta.name,
              path: currentPath,
              matchType: "value",
              snippet: str.slice(0, 120),
            });
          }
        }
      }

      traverse(record.value, "", 0);
    }
  }

  return {
    items: matches,
    total: matches.length,
    ...(truncated ? { truncated: true } : {}),
  };
}
