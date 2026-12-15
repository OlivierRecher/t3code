import { describe, expect, it } from "vite-plus/test";

import {
  compute,
  estimate,
  footprintAggregate,
  FOOTPRINT_COEFFICIENTS,
  modelClass,
  type FootprintParams,
} from "./usageFootprint.ts";

const tokens = {
  uncachedInputTokens: 1000,
  cachedInputTokens: 10_000,
  cacheCreationTokens: 500,
  outputTokens: 1000,
  reasoningTokens: 0,
};
const standardOnly = { standard: 1, fast: 0, ultrafast: 0, premium: 0 };

describe("modelClass", () => {
  it.each([
    ["claude-opus-4-6", "opus"],
    ["claude-sonnet-4-5-20250929", "sonnet"],
    ["claude-haiku-4-5", "haiku"],
    ["Claude-Fable-5-2[1m]", "fable"],
    ["claude-mythos-1", "fable"],
    ["us.anthropic.claude-opus-5-5-v1:0", "opus"],
    ["gpt-5.2-codex", null],
    ["", null],
  ])("maps %s to %s", (model, expected) => {
    expect(modelClass(model)).toBe(expected);
  });
});

describe("compute", () => {
  const params: FootprintParams = {
    e_out: { haiku: 0.0003, sonnet: 0.001, opus: 0.002, fable: 0.004 },
    l_ref: { haiku: 20_000, sonnet: 50_000, opus: 100_000, fable: 100_000 },
    w_in: 0.2,
    w_cr: 0.02,
    speed_fast: 3,
    overhead: 2,
    pue: 1.1,
    grid_g_per_kwh: 400,
    embodied_g_per_kwh: 50,
    wue_onsite_l_per_kwh: 0.5,
    water_offsite_l_per_kwh: 3,
    web_search_wh: 0.3,
  };

  it("matches a hand-checked tally", () => {
    const result = compute(
      {
        // Accelerator Wh: output 2, input 0.4, cache write 0.2, cache read 0.4, and context
        // 0.002 × (1000 × 100K + 0.2 × 1500 × 100K) / 100K = 2.6.
        "opus|standard": {
          input: 1000,
          cacheWrite: 500,
          cacheRead: 10_000,
          output: 1000,
          outCtx: 1000 * 100_000,
          inCtx: 1500 * 100_000,
          webSearches: 2,
        },
        // 0.001 Wh × 3 (fast) × 1000 output tokens = 3 Wh.
        "sonnet|fast": {
          input: 0,
          cacheWrite: 0,
          cacheRead: 0,
          output: 1000,
          outCtx: 0,
          inCtx: 0,
          webSearches: 0,
        },
      },
      params,
    );
    // Server: 8.6 Wh × 2 + 0.6 Wh of web search = 17.8 Wh; facility: × 1.1 = 19.58 Wh.
    expect(result.energyWh).toBeCloseTo(19.58, 10);
    expect(result.co2eG).toBeCloseTo(0.01958 * (400 + 50), 10);
    expect(result.waterL).toBeCloseTo(0.0178 * 0.5 + 0.01958 * 3, 10);
    expect(result.share.context).toBeCloseTo(2.6 / 8.9, 10);
    expect(result.share.web).toBeCloseTo(0.3 / 8.9, 10);
  });
});

describe("estimate", () => {
  const aggregate = footprintAggregate([
    { model: "claude-opus-4-6", costUsd: 1, speedCost: standardOnly, tokens, records: 4 },
  ]);

  it("brackets the central value with a reproducible 5–95% interval", () => {
    if (aggregate === null) throw new Error("expected a Claude aggregate");
    const result = estimate(aggregate, FOOTPRINT_COEFFICIENTS);
    for (const metric of [result.energyWh, result.co2eG, result.waterL]) {
      expect(metric.low).toBeGreaterThan(0);
      expect(metric.low).toBeLessThanOrEqual(metric.central);
      expect(metric.central).toBeLessThanOrEqual(metric.high);
    }
    expect(estimate(aggregate, FOOTPRINT_COEFFICIENTS)).toEqual(result);
  });
});

describe("footprintAggregate", () => {
  it("ignores models outside Claude's families", () => {
    const codex = {
      model: "gpt-5.2-codex",
      costUsd: 1,
      speedCost: standardOnly,
      tokens,
      records: 1,
    };
    expect(footprintAggregate([codex, { ...codex, model: "grok-4" }])).toBeNull();
    expect(
      Object.keys(footprintAggregate([codex, { ...codex, model: "claude-sonnet-4-5" }]) ?? {}),
    ).toEqual(["sonnet|standard"]);
  });

  it("gives every call the model's mean context", () => {
    const aggregate = footprintAggregate([
      { model: "claude-opus-4-6", costUsd: 1, speedCost: standardOnly, tokens, records: 2 },
    ]);
    // (1000 + 10,000 + 500) input-side tokens over 2 calls: 5750 tokens of context each.
    expect(aggregate?.["opus|standard"]?.outCtx).toBe(1000 * 5750);
    expect(aggregate?.["opus|standard"]?.inCtx).toBe(1500 * 5750);
  });

  it("splits tokens by fast mode's share of standard-rate cost", () => {
    // $4 at standard rates: $2 ran standard, $2 ran fast and cost $6 more.
    const aggregate = footprintAggregate([
      {
        model: "claude-opus-4-6",
        costUsd: 10,
        speedCost: { standard: 2, fast: 8, ultrafast: 0, premium: 6 },
        tokens,
        records: 2,
      },
    ]);
    expect(aggregate?.["opus|standard"]?.output).toBe(500);
    expect(aggregate?.["opus|fast"]?.output).toBe(500);
    expect(aggregate?.["opus|fast"]?.cacheRead).toBe(5000);
  });
});
