import {
  centralParams,
  compute,
  estimate,
  footprintAggregate,
  FOOTPRINT_COEFFICIENTS,
  type CoefficientRange,
} from "@t3tools/shared/usageFootprint";
import type { ModelTotals } from "@t3tools/shared/usageMerge";
import { ExternalLinkIcon, InfoIcon } from "lucide-react";
import { T, useGT, useLocale, Var } from "gt-react";

import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const METHODOLOGY_URL = "https://github.com/OlivierRecher/claude-empreinte";
const CENTRAL_PARAMS = centralParams(FOOTPRINT_COEFFICIENTS);

type Scale = readonly (readonly [factor: number, unit: string])[];
const MASS: Scale = [
  [1e6, "t"],
  [1e3, "kg"],
  [1, "g"],
];
const ENERGY: Scale = [
  [1e6, "MWh"],
  [1e3, "kWh"],
  [1, "Wh"],
];
const VOLUME: Scale = [
  [1e3, "m³"],
  [1, "L"],
  [1e-3, "mL"],
];
const DISTANCE: Scale = [
  [1, "km"],
  [1e-3, "m"],
];

// Two significant digits, whole numbers from 100 up, like the companion CLI.
function quantity(amount: number, scale: Scale, locale: string) {
  const [factor, unit] = scale.find(([factor]) => amount >= factor) ?? scale.at(-1) ?? [1, ""];
  const value = amount / factor;
  const magnitude = Math.abs(value);
  const fractionDigits =
    magnitude >= 100 || magnitude === 0 ? 0 : Math.max(0, 1 - Math.floor(Math.log10(magnitude)));
  return {
    value: new Intl.NumberFormat(locale, { maximumFractionDigits: fractionDigits }).format(value),
    unit,
  };
}

function formatQuantity(amount: number, scale: Scale, locale: string): string {
  const { value, unit } = quantity(amount, scale, locale);
  return `${value}\u00a0${unit}`;
}

// No-break spaces and a word joiner after the dash keep a range on one line.
function formatRange(range: CoefficientRange, scale: Scale, locale: string): string {
  const low = quantity(range.low, scale, locale);
  const high = quantity(range.high, scale, locale);
  return low.unit === high.unit
    ? `${low.value}–\u2060${high.value}\u00a0${high.unit}`
    : `${low.value}\u00a0${low.unit}\u00a0–\u00a0${high.value}\u00a0${high.unit}`;
}

/** A model's central CO₂e, or null outside Claude's model families. */
export function formatModelCo2e(model: ModelTotals, locale: string): string | null {
  const aggregate = footprintAggregate([model]);
  if (aggregate === null) return null;
  return formatQuantity(compute(aggregate, CENTRAL_PARAMS).co2eG, MASS, locale);
}

/** Energy, CO₂e and water for the window's Claude models, with their 5–95% range on hover. */
export function UsageFootprintSummary({
  models,
  figureClassName,
}: {
  readonly models: readonly ModelTotals[];
  readonly figureClassName: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const aggregate = footprintAggregate(models);
  if (aggregate === null) return null;
  const { co2eG, energyWh, waterL } = estimate(aggregate, FOOTPRINT_COEFFICIENTS);
  if (co2eG.central <= 0) return null;
  const co2e = formatQuantity(co2eG.central, MASS, locale);
  const energy = formatQuantity(energyWh.central, ENERGY, locale);
  const water = formatQuantity(waterL.central, VOLUME, locale);
  const distance = formatQuantity(
    co2eG.central / FOOTPRINT_COEFFICIENTS.comparisons.car_g_per_km,
    DISTANCE,
    locale,
  );
  const co2eRange = formatRange(co2eG, MASS, locale);
  const energyRange = formatRange(energyWh, ENERGY, locale);
  const waterRange = formatRange(waterL, VOLUME, locale);

  return (
    <p className="inline-flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      <span className={figureClassName}>
        <T>
          Claude ≈{" "}
          <span className="text-foreground tabular-nums">
            <Var>{co2e}</Var> CO₂e
          </span>{" "}
          · <Var>{energy}</Var> · <Var>{water}</Var> water
        </T>
      </span>
      <Popover>
        <PopoverTrigger
          openOnHover
          render={<InlineButton tone="muted" />}
          aria-label={gt`Environmental footprint details`}
        >
          <InfoIcon className="size-3" aria-hidden />
        </PopoverTrigger>
        <PopoverPopup side="top" tooltipStyle>
          <div className="flex max-w-72 flex-col items-start gap-0.5">
            <span className="text-foreground">
              <T>Estimated footprint of Claude models only</T>
            </span>
            <span className="text-muted-foreground tabular-nums">
              {gt`5–95% range: ${{ co2eRange }} CO₂e, ${{ energyRange }}, ${{ waterRange }} water`}
            </span>
            <span className="text-muted-foreground">
              {gt`As much CO₂e as driving ${{ distance }} in an average car`}
            </span>
            <InlineButton
              render={<a href={METHODOLOGY_URL} target="_blank" rel="noreferrer noopener" />}
            >
              <T>How is this estimated?</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          </div>
        </PopoverPopup>
      </Popover>
    </p>
  );
}
