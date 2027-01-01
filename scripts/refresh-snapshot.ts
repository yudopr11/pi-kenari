// Refresh data/snapshot.json from the live Kenari catalog.
//
// Usage:
//   node scripts/refresh-snapshot.ts            fetch /v1/models + live USD/IDR rate
//   node scripts/refresh-snapshot.ts --from catalog.json --fx 16500
//   node scripts/refresh-snapshot.ts --dry-run  print stats, do not write
//
// The key is read from KENARI_API_KEY or ~/.pi/agent/secrets.json (the catalog itself
// is public; the key is only sent when present, matching kenari-cli).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCatalog, isChat } from "../src/catalog.ts";
import { loadConfig, resolveKeyInfo, SNAPSHOT_FILE, snapshotBody } from "../src/config.ts";
import { fetchIdrPerUsd, Gateway } from "../src/gateway.ts";
import type { Snapshot } from "../src/config.ts";
import type { JsonValue } from "../src/types.ts";

interface Args {
  from: string | null;
  fx: number | null;
  dryRun: boolean;
  origin: string | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { from: null, fx: null, dryRun: false, origin: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--from") {
      args.from = argv[++index] ?? null;
      if (args.from === null) throw new Error("--from needs a file path");
    } else if (flag === "--fx") {
      const raw = argv[++index];
      const value = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--fx needs a positive number");
      args.fx = value;
    } else if (flag === "--origin") {
      args.origin = argv[++index] ?? null;
      if (args.origin === null) throw new Error("--origin needs a URL");
    } else if (flag === "--dry-run") {
      args.dryRun = true;
    } else {
      throw new Error(`unknown argument "${flag}"`);
    }
  }
  return args;
}

async function loadCatalog(args: Args, origin: string, key: string | null) {
  if (args.from !== null) {
    const text = fs.readFileSync(args.from, "utf8");
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error(`cannot parse ${args.from}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    return { parsed: parseCatalog(parsed), raw: parsed };
  }
  const gateway = new Gateway({ origin, key });
  const body = await gateway.getJson("/v1/models", "catalog");
  return { parsed: parseCatalog(body), raw: body };
}

async function resolveRate(args: Args, configRate: number | null): Promise<{ rate: number | null; source: string }> {
  if (args.fx !== null) return { rate: args.fx, source: "command line" };
  if (configRate !== null) return { rate: configRate, source: "KENARI_IDR_PER_USD" };
  const live = await fetchIdrPerUsd();
  if (live) return { rate: live.idrPerUsd, source: live.source };
  return { rate: null, source: "unavailable" };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const origin = args.origin ?? config.config.origin;
  const keyInfo = resolveKeyInfo({});
  const { parsed, raw } = await loadCatalog(args, origin, keyInfo?.key ?? null);
  for (const warning of parsed.warnings) console.warn(`warning: ${warning}`);
  const { rate, source } = await resolveRate(args, config.config.idrPerUsd);
  if (rate === null) console.warn("warning: no USD/IDR rate; snapshot cost will fall back to the runtime rate");

  const snapshot: Snapshot = {
    version: 1,
    fetchedAt: Math.floor(Date.now() / 1000),
    origin,
    idrPerUsd: rate,
    fxSource: source === "unavailable" ? null : source,
    specs: parsed.models.filter(isChat),
  };

  const chat = parsed.models.filter(isChat);
  const protocols = new Map<string, number>();
  for (const spec of chat) {
    const key = spec.protocols.length > 0 ? spec.protocols.join("+") : "none";
    protocols.set(key, (protocols.get(key) ?? 0) + 1);
  }
  const reasoning = {
    true: parsed.models.filter((spec) => spec.reasoning.supported === true).length,
    false: parsed.models.filter((spec) => spec.reasoning.supported === false).length,
    omitted: parsed.models.filter((spec) => spec.reasoning.supported === null).length,
  };
  console.log(
    JSON.stringify(
      {
        entries: parsed.models.length,
        chat: chat.length,
        protocols: Object.fromEntries(protocols),
        reasoning,
        withLevels: parsed.models.filter((spec) => spec.reasoning.efforts !== null && spec.reasoning.efforts.length > 0).length,
        free: parsed.models.filter((spec) => spec.price?.free === true).length,
        rate,
        fxSource: snapshot.fxSource,
        bytes: Buffer.byteLength(JSON.stringify(raw)),
      },
      null,
      2,
    ),
  );

  if (args.dryRun) {
    console.log("dry run: snapshot not written");
    return;
  }
  const target = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "data", "snapshot.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, snapshotBody(snapshot), "utf8");
  fs.renameSync(tmp, target);
  console.log(`wrote ${path.relative(process.cwd(), target)} (${snapshot.specs.length} specs)`);
  if (SNAPSHOT_FILE !== target) console.log(`note: bundled snapshot path is ${SNAPSHOT_FILE}`);
}

main().catch((cause: unknown) => {
  console.error(`refresh-snapshot failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exitCode = 1;
});
