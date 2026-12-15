import coefficients from "./usageFootprintCoefficients.json" with { type: "json" };
import type { ModelTotals } from "./usageMerge.ts";

/** A coefficient's 5th percentile, median and 95th percentile; `low` is always the lower-impact side. */
export interface CoefficientRange {
  readonly low: number;
  readonly central: number;
  readonly high: number;
}

const MODEL_CLASSES = ["haiku", "sonnet", "opus", "fable"] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];

export type FootprintSpeed = "standard" | "fast";
const SPEEDS: readonly FootprintSpeed[] = ["standard", "fast"];

/** The shape of `data/coefficients.json` in https://github.com/OlivierRecher/claude-empreinte. */
export interface FootprintCoefficients {
  readonly version: string;
  readonly params: {
    /** Accelerator Wh per output token, short context, standard speed. */
    readonly e_out: Readonly<Record<ModelClass, CoefficientRange>>;
    /** Context length, in tokens, at which the cost per token doubles. */
    readonly l_ref: Readonly<Record<ModelClass, CoefficientRange>>;
    /** Uncached input and cache-write tokens, in output-token equivalents. */
    readonly w_in: CoefficientRange;
    /** Cache-read tokens, in output-token equivalents. */
    readonly w_cr: CoefficientRange;
    readonly speed_fast: CoefficientRange;
    /** Server Wh per accelerator Wh, before PUE. */
    readonly overhead: CoefficientRange;
    readonly pue: CoefficientRange;
    readonly grid_g_per_kwh: CoefficientRange;
    /** Hardware manufacturing, amortized per facility kWh. */
    readonly embodied_g_per_kwh: CoefficientRange;
    /** Per server kWh. */
    readonly wue_onsite_l_per_kwh: CoefficientRange;
    /** Water used to generate a kWh of the facility's electricity. */
    readonly water_offsite_l_per_kwh: CoefficientRange;
    readonly web_search_wh: CoefficientRange;
  };
  readonly comparisons: {
    readonly car_g_per_km: number;
  };
}

// A copy of claude-empreinte's data/coefficients.json; replace the file to update.
export const FOOTPRINT_COEFFICIENTS: FootprintCoefficients = coefficients;

type CoefficientTree = { readonly [key: string]: CoefficientRange | CoefficientTree };
type Resolved<T> = {
  readonly [K in keyof T]: T[K] extends CoefficientRange ? number : Resolved<T[K]>;
};

/** One value per coefficient: the median, or one Monte-Carlo draw. */
export type FootprintParams = Resolved<FootprintCoefficients["params"]>;

export interface FootprintTally {
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  /** Σ output × context size; each processed token rereads the whole context's KV cache. */
  readonly outCtx: number;
  /** Σ (input + cache write) × context size. */
  readonly inCtx: number;
  readonly webSearches: number;
}

type FootprintKey = `${ModelClass}|${FootprintSpeed}`;
export type FootprintAggregate = Partial<Record<FootprintKey, FootprintTally>>;

interface FootprintParts {
  output: number;
  context: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  web: number;
}

export interface FootprintResult {
  /** Metered at the data center, after PUE. */
  readonly energyWh: number;
  readonly co2eG: number;
  readonly waterL: number;
  /** Each term's share of the server's energy. */
  readonly share: Readonly<Record<keyof FootprintParts, number>>;
}

/** `claude-opus-5-5` → `opus`; null for models outside Claude's families. */
export function modelClass(model: string): ModelClass | null {
  const id = model.toLowerCase();
  if (id.includes("fable") || id.includes("mythos")) return "fable";
  for (const candidate of ["opus", "sonnet", "haiku"] as const) {
    if (id.includes(candidate)) return candidate;
  }
  return null;
}

// Buckets split cost by speed, not tokens. Claude bills only standard and fast, so the whole
// premium is fast mode's, and fast mode's share of standard-rate cost stands in for its tokens.
function fastShare({ costUsd, speedCost }: Pick<ModelTotals, "costUsd" | "speedCost">): number {
  const standardRateCost = costUsd - speedCost.premium;
  if (speedCost.fast <= 0 || standardRateCost <= 0) return 0;
  return Math.min(1, Math.max(0, (speedCost.fast - speedCost.premium) / standardRateCost));
}

/**
 * Tallies Claude models' tokens by class and speed; null when none are Claude's. Usage totals keep
 * no per-call context sizes or web searches. A record is one API call whose context is all of its
 * input, so each model's mean context stands in for every call's; on real Claude Code history this
 * lands within a few percent of per-call tallies.
 */
export function footprintAggregate(
  models: readonly Pick<ModelTotals, "model" | "costUsd" | "speedCost" | "tokens" | "records">[],
): FootprintAggregate | null {
  const aggregate: Partial<
    Record<FootprintKey, { -readonly [F in keyof FootprintTally]: number }>
  > = {};
  let empty = true;
  for (const model of models) {
    const cls = modelClass(model.model);
    if (cls === null) continue;
    const { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens } =
      model.tokens;
    const meanContext =
      model.records > 0
        ? (uncachedInputTokens + cachedInputTokens + cacheCreationTokens) / model.records
        : 0;
    const fast = fastShare(model);
    for (const speed of SPEEDS) {
      const share = speed === "fast" ? fast : 1 - fast;
      if (share <= 0) continue;
      const tally = (aggregate[`${cls}|${speed}`] ??= {
        input: 0,
        cacheWrite: 0,
        cacheRead: 0,
        output: 0,
        outCtx: 0,
        inCtx: 0,
        webSearches: 0,
      });
      tally.input += uncachedInputTokens * share;
      tally.cacheWrite += cacheCreationTokens * share;
      tally.cacheRead += cachedInputTokens * share;
      tally.output += outputTokens * share;
      tally.outCtx += outputTokens * share * meanContext;
      tally.inCtx += (uncachedInputTokens + cacheCreationTokens) * share * meanContext;
      empty = false;
    }
  }
  return empty ? null : aggregate;
}

function isRange(value: CoefficientRange | CoefficientTree): value is CoefficientRange {
  return "central" in value;
}

// Walks coefficients in declaration order, so seeded draws match the companion CLI's.
function resolve<T extends CoefficientTree>(
  tree: T,
  value: (range: CoefficientRange, group: string) => number,
  group = "",
): Resolved<T> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(tree)) {
    out[key] = isRange(entry) ? value(entry, group) : resolve(entry, value, key);
  }
  return out as Resolved<T>;
}

export function centralParams(
  coefficients: Pick<FootprintCoefficients, "params">,
): FootprintParams {
  return resolve(coefficients.params, (range) => range.central);
}

/** Deterministic footprint of an aggregate for one value per coefficient. */
export function compute(aggregate: FootprintAggregate, p: FootprintParams): FootprintResult {
  const parts: FootprintParts = {
    output: 0,
    context: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    web: 0,
  };
  for (const cls of MODEL_CLASSES) {
    for (const speed of SPEEDS) {
      const t = aggregate[`${cls}|${speed}`];
      if (t === undefined) continue;
      const e = p.e_out[cls] * (speed === "fast" ? p.speed_fast : 1);
      // e_out × [(output + w_in × (input + cache write)) × (1 + L / l_ref) + w_cr × cache read]
      parts.output += e * t.output;
      parts.input += e * p.w_in * t.input;
      parts.cacheWrite += e * p.w_in * t.cacheWrite;
      parts.context += (e * (t.outCtx + p.w_in * t.inCtx)) / p.l_ref[cls];
      parts.cacheRead += e * p.w_cr * t.cacheRead;
      parts.web += p.web_search_wh * t.webSearches;
    }
  }
  const accelWh = parts.output + parts.context + parts.input + parts.cacheWrite + parts.cacheRead;
  const serverWh = accelWh * p.overhead + parts.web;
  const facilityWh = serverWh * p.pue;
  const co2eG = (facilityWh / 1000) * (p.grid_g_per_kwh + p.embodied_g_per_kwh);
  const waterL =
    (serverWh / 1000) * p.wue_onsite_l_per_kwh + (facilityWh / 1000) * p.water_offsite_l_per_kwh;
  const total = accelWh + parts.web / p.overhead || 1;
  const share = {
    output: parts.output / total,
    context: parts.context / total,
    input: parts.input / total,
    cacheWrite: parts.cacheWrite / total,
    cacheRead: parts.cacheRead / total,
    web: parts.web / p.overhead / total,
  };
  return { energyWh: facilityWh, co2eG, waterL, share };
}

export interface FootprintEstimate {
  readonly energyWh: CoefficientRange;
  readonly co2eG: CoefficientRange;
  readonly waterL: CoefficientRange;
  readonly share: FootprintResult["share"];
}

/**
 * Central footprint with a 5–95% interval. Each coefficient follows a skewed log-normal fitted
 * to (low, central, high) = (P5, median, P95). Each per-class group (e_out, l_ref) shares one
 * draw: underestimating Opus likely means underestimating Sonnet too.
 */
export function estimate(
  aggregate: FootprintAggregate,
  coefficients: Pick<FootprintCoefficients, "params">,
  { samples = 4000, seed = 42 }: { readonly samples?: number; readonly seed?: number } = {},
): FootprintEstimate {
  const central = compute(aggregate, centralParams(coefficients));
  const rnd = mulberry32(seed);
  const energyWh = new Float64Array(samples);
  const co2eG = new Float64Array(samples);
  const waterL = new Float64Array(samples);
  for (let i = 0; i < samples; i++) {
    const shared = new Map([
      ["e_out", gauss(rnd)],
      ["l_ref", gauss(rnd)],
    ]);
    const params = resolve(coefficients.params, (range, group) =>
      sampleRange(range, shared.get(group) ?? gauss(rnd)),
    );
    const result = compute(aggregate, params);
    energyWh[i] = result.energyWh;
    co2eG[i] = result.co2eG;
    waterL[i] = result.waterL;
  }
  const bounds = (draws: Float64Array, value: number): CoefficientRange => {
    const sorted = draws.sort();
    return { low: quantile(sorted, 0.05), central: value, high: quantile(sorted, 0.95) };
  };
  return {
    energyWh: bounds(energyWh, central.energyWh),
    co2eG: bounds(co2eG, central.co2eG),
    waterL: bounds(waterL, central.waterL),
    share: central.share,
  };
}

const Z95 = 1.6448536269514722;

// Moves |z| / 1.645 of the way from central toward high (z ≥ 0) or low (z < 0).
function sampleRange({ low, central, high }: CoefficientRange, z: number): number {
  const bound = z >= 0 ? high : low;
  const k = Math.abs(z) / Z95;
  if (bound === central) return central;
  if (central > 0 && bound > 0) return central * Math.exp(k * Math.log(bound / central));
  return Math.max(0, central + k * (bound - central));
}

function quantile(sorted: Float64Array, q: number): number {
  if (sorted.length === 0) return 0;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  const low = sorted[lo] ?? 0;
  return low + ((sorted[hi] ?? low) - low) * (i - lo);
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rnd: () => number): number {
  let u = 0;
  while (u === 0) u = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}
