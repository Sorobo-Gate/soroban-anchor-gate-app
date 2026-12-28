/**
 * Pure analytics calculations and chart geometry for the `/analytics` overview.
 *
 * All functions are deterministic and free of React/browser dependencies so
 * they can be unit-tested with Node's built-in test runner.
 */

export type AnalyticsEscrowStatus = "Funded" | "Disbursed" | "Refunded" | "Disputed";

export interface AnalyticsEscrow {
  id: string;
  /** Token symbol, e.g. XLM, USDC, EURC. */
  token: string;
  /** Whole-token amount (not base units). Non-finite or negative values are ignored. */
  amount: number;
  status: AnalyticsEscrowStatus;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ISO-8601 settlement timestamp for Disbursed/Refunded escrows. */
  settledAt?: string;
}

/** Escrows whose funds are still held by (or awaiting resolution from) the contract. */
export const ACTIVE_ESCROW_STATUSES: readonly AnalyticsEscrowStatus[] = ["Funded", "Disputed"];

/** Escrows whose funds have left the contract. */
export const SETTLED_ESCROW_STATUSES: readonly AnalyticsEscrowStatus[] = ["Disbursed", "Refunded"];

/** Illustrative USD prices used when no external oracle feed is wired in. */
export const DEFAULT_TOKEN_PRICES_USD: Readonly<Record<string, number>> = {
  XLM: 0.1,
  USDC: 1,
  EURC: 1.1,
};

/** Palette used by the currency distribution donut chart. */
export const DONUT_COLORS: readonly string[] = [
  "#0284c7",
  "#38bdf8",
  "#22c55e",
  "#f59e0b",
  "#a855f7",
  "#ef4444",
];

export interface AnalyticsMetrics {
  /** USD value of funds locked in active (Funded/Disputed) escrows. */
  tvlUsd: number;
  /** Cumulative USD value of every escrow ever created. */
  totalVolumeUsd: number;
  /** Count of escrows in an active status. */
  activeEscrows: number;
  /** Count of Disbursed + Refunded escrows. */
  resolvedEscrows: number;
  /** Count of every escrow in the dataset. */
  totalEscrows: number;
  /** USD value that has left the contract via disbursement or refund. */
  settledVolumeUsd: number;
}

export interface CurrencySlice {
  token: string;
  /** Whole-token amount held in active escrows. */
  amount: number;
  /** USD value of the active amount. */
  usdValue: number;
  /** Fraction of the total (0..1) represented by this slice. */
  share: number;
  color: string;
}

export interface DailyVolumePoint {
  /** UTC date key in YYYY-MM-DD form. */
  date: string;
  /** Short UTC label, e.g. "Dec 26". */
  label: string;
  volumeUsd: number;
  count: number;
}

export interface DonutSegment {
  token: string;
  share: number;
  color: string;
  /** Stroke length for this segment. */
  dashLength: number;
  /** Gap length after this segment. */
  gapLength: number;
  /** Cumulative start offset (positive, subtracted from dashoffset). */
  offset: number;
}

export interface DonutGeometry {
  circumference: number;
  segments: DonutSegment[];
}

export interface BarPoint {
  date: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  volumeUsd: number;
  count: number;
}

export interface BarGeometry {
  bars: BarPoint[];
  maxVolumeUsd: number;
  baselineY: number;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
}

function safeAmount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function priceFor(token: string, prices: Readonly<Record<string, number>>): number {
  const price = prices[token];
  return Number.isFinite(price) && (price as number) > 0 ? (price as number) : 0;
}

/** Converts a whole-token amount to USD using the supplied price table. */
export function toUsdValue(
  amount: number,
  token: string,
  prices: Readonly<Record<string, number>> = DEFAULT_TOKEN_PRICES_USD
): number {
  return roundCurrency(safeAmount(amount) * priceFor(token, prices));
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Computes the headline metric cards from a list of escrow records. */
export function computeMetrics(
  records: readonly AnalyticsEscrow[],
  prices: Readonly<Record<string, number>> = DEFAULT_TOKEN_PRICES_USD
): AnalyticsMetrics {
  let tvlUsd = 0;
  let totalVolumeUsd = 0;
  let settledVolumeUsd = 0;
  let activeEscrows = 0;
  let resolvedEscrows = 0;

  for (const record of records) {
    const usd = safeAmount(record.amount) * priceFor(record.token, prices);
    totalVolumeUsd += usd;
    if (ACTIVE_ESCROW_STATUSES.includes(record.status)) {
      activeEscrows += 1;
      tvlUsd += usd;
    } else if (SETTLED_ESCROW_STATUSES.includes(record.status)) {
      resolvedEscrows += 1;
      settledVolumeUsd += usd;
    }
  }

  return {
    tvlUsd: roundCurrency(tvlUsd),
    totalVolumeUsd: roundCurrency(totalVolumeUsd),
    activeEscrows,
    resolvedEscrows,
    totalEscrows: records.length,
    settledVolumeUsd: roundCurrency(settledVolumeUsd),
  };
}

/** Aggregates active escrow amounts by token, sorted by USD value descending. */
export function computeCurrencyDistribution(
  records: readonly AnalyticsEscrow[],
  prices: Readonly<Record<string, number>> = DEFAULT_TOKEN_PRICES_USD,
  statuses: readonly AnalyticsEscrowStatus[] = ACTIVE_ESCROW_STATUSES
): CurrencySlice[] {
  const totals = new Map<string, { amount: number; usdValue: number }>();

  for (const record of records) {
    if (!statuses.includes(record.status)) continue;
    const amount = safeAmount(record.amount);
    if (amount === 0) continue;
    const existing = totals.get(record.token) ?? { amount: 0, usdValue: 0 };
    existing.amount += amount;
    existing.usdValue += amount * priceFor(record.token, prices);
    totals.set(record.token, existing);
  }

  const entries = [...totals.entries()];
  if (entries.length === 0) return [];

  const totalUsd = entries.reduce((sum, [, value]) => sum + value.usdValue, 0);
  const totalAmount = entries.reduce((sum, [, value]) => sum + value.amount, 0);

  return entries
    .map(([token, value], index) => {
      const share =
        totalUsd > 0
          ? value.usdValue / totalUsd
          : totalAmount > 0
            ? value.amount / totalAmount
            : 0;
      return {
        token,
        amount: value.amount,
        usdValue: roundCurrency(value.usdValue),
        share,
        color: DONUT_COLORS[index % DONUT_COLORS.length],
      };
    })
    .sort((a, b) => b.usdValue - a.usdValue || b.amount - a.amount || a.token.localeCompare(b.token));
}

/**
 * Returns one bucket per UTC day for the last `days` days ending at
 * `referenceDate` (inclusive), oldest first. Only Disbursed/Refunded escrows
 * count toward settlement volume; the settlement date is `settledAt` when set,
 * otherwise `createdAt`.
 */
export function computeDailySettlementVolume(
  records: readonly AnalyticsEscrow[],
  days: number = 7,
  referenceDate: Date | string = new Date(),
  prices: Readonly<Record<string, number>> = DEFAULT_TOKEN_PRICES_USD
): DailyVolumePoint[] {
  const safeDays = Math.min(90, Math.max(1, Math.floor(Number.isFinite(days) ? days : 7)));
  const reference = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const referenceMs = Number.isNaN(reference.getTime()) ? Date.now() : reference.getTime();

  const end = startOfUtcDay(referenceMs);
  const buckets = new Map<string, { volumeUsd: number; count: number }>();
  const orderedDates: string[] = [];

  for (let offset = safeDays - 1; offset >= 0; offset--) {
    const dayMs = end - offset * 86_400_000;
    const key = toUtcDateKey(dayMs);
    orderedDates.push(key);
    buckets.set(key, { volumeUsd: 0, count: 0 });
  }

  for (const record of records) {
    if (!SETTLED_ESCROW_STATUSES.includes(record.status)) continue;
    const settlement = record.settledAt ?? record.createdAt;
    const timestamp = Date.parse(settlement);
    if (Number.isNaN(timestamp)) continue;
    const key = toUtcDateKey(timestamp);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.volumeUsd += safeAmount(record.amount) * priceFor(record.token, prices);
    bucket.count += 1;
  }

  return orderedDates.map((date) => {
    const bucket = buckets.get(date) ?? { volumeUsd: 0, count: 0 };
    return {
      date,
      label: formatShortUtcDate(date),
      volumeUsd: roundCurrency(bucket.volumeUsd),
      count: bucket.count,
    };
  });
}

function startOfUtcDay(timestampMs: number): number {
  const date = new Date(timestampMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function toUtcDateKey(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatShortUtcDate(dateKey: string): string {
  const [, month, day] = dateKey.split("-");
  const monthIndex = Number(month) - 1;
  const monthName = SHORT_MONTHS[monthIndex] ?? month;
  return `${monthName} ${Number(day)}`;
}

/** Formats a USD value for metric cards and chart labels. */
export function formatUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
}

/** Formats a compact USD value for axis labels (e.g. $1.2K). */
export function formatCompactUsd(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(safe);
}

/** Formats a whole-token amount with thousands separators. */
export function formatTokenAmount(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(safe);
}

/** Formats a 0..1 share as a percentage string with one decimal. */
export function formatSharePercent(share: number): string {
  const safe = Number.isFinite(share) ? Math.max(0, Math.min(1, share)) : 0;
  return `${(safe * 100).toFixed(1)}%`;
}

/**
 * Computes SVG circle stroke geometry for a donut chart.
 * Each segment is drawn on a circle of the given radius; offsets accumulate
 * around the circumference.
 */
export function buildDonutGeometry(
  data: readonly CurrencySlice[],
  radius: number
): DonutGeometry {
  const safeRadius = Number.isFinite(radius) && radius > 0 ? radius : 0;
  const circumference = 2 * Math.PI * safeRadius;
  let cumulativeShare = 0;

  const segments = data.map((slice) => {
    const share = Number.isFinite(slice.share) ? Math.max(0, Math.min(1, slice.share)) : 0;
    const dashLength = circumference * share;
    const offset = circumference * cumulativeShare;
    cumulativeShare = Math.min(1, cumulativeShare + share);
    return {
      token: slice.token,
      share,
      color: slice.color,
      dashLength,
      gapLength: Math.max(0, circumference - dashLength),
      offset,
    };
  });

  return { circumference, segments };
}

/** Computes SVG bar geometry for the daily settlement volume chart. */
export function buildBarGeometry(
  data: readonly DailyVolumePoint[],
  width: number,
  height: number,
  padding: { left?: number; right?: number; top?: number; bottom?: number } = {}
): BarGeometry {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 0;
  const plotLeft = padding.left ?? 48;
  const plotRight = Math.max(plotLeft, safeWidth - (padding.right ?? 12));
  const plotTop = padding.top ?? 16;
  const plotBottom = Math.max(plotTop, safeHeight - (padding.bottom ?? 32));
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const maxVolumeUsd = data.reduce((max, point) => Math.max(max, safeAmount(point.volumeUsd)), 0);

  if (data.length === 0 || plotWidth <= 0 || plotHeight <= 0) {
    return {
      bars: [],
      maxVolumeUsd,
      baselineY: plotBottom,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
    };
  }

  const slotWidth = plotWidth / data.length;
  const barWidth = Math.max(2, slotWidth * 0.6);

  const bars = data.map((point, index) => {
    const value = safeAmount(point.volumeUsd);
    const barHeight = maxVolumeUsd > 0 ? (value / maxVolumeUsd) * plotHeight : 0;
    return {
      date: point.date,
      label: point.label,
      x: plotLeft + index * slotWidth + (slotWidth - barWidth) / 2,
      y: plotBottom - barHeight,
      width: barWidth,
      height: barHeight,
      volumeUsd: roundCurrency(value),
      count: point.count,
    };
  });

  return {
    bars,
    maxVolumeUsd,
    baselineY: plotBottom,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
  };
}

/** Returns the latest record timestamp (ISO string) in the dataset, or null. */
export function latestRecordDate(records: readonly AnalyticsEscrow[]): string | null {
  let latest: number | null = null;
  for (const record of records) {
    for (const candidate of [record.settledAt, record.createdAt]) {
      if (!candidate) continue;
      const parsed = Date.parse(candidate);
      if (Number.isNaN(parsed)) continue;
      if (latest === null || parsed > latest) latest = parsed;
    }
  }
  return latest === null ? null : new Date(latest).toISOString();
}

/** Deterministic sample dataset used by the demo analytics dashboard. */
export const SAMPLE_ANALYTICS_ESCROWS: readonly AnalyticsEscrow[] = [
  {
    id: "E-101",
    token: "USDC",
    amount: 120000,
    status: "Funded",
    createdAt: "2026-12-18T09:15:00Z",
  },
  {
    id: "E-102",
    token: "XLM",
    amount: 850000,
    status: "Funded",
    createdAt: "2026-12-19T11:30:00Z",
  },
  {
    id: "E-103",
    token: "USDC",
    amount: 48000,
    status: "Disbursed",
    createdAt: "2026-12-19T14:00:00Z",
    settledAt: "2026-12-20T10:05:00Z",
  },
  {
    id: "E-104",
    token: "EURC",
    amount: 60000,
    status: "Funded",
    createdAt: "2026-12-20T08:45:00Z",
  },
  {
    id: "E-105",
    token: "XLM",
    amount: 320000,
    status: "Disbursed",
    createdAt: "2026-12-20T16:20:00Z",
    settledAt: "2026-12-21T09:40:00Z",
  },
  {
    id: "E-106",
    token: "USDC",
    amount: 75000,
    status: "Disbursed",
    createdAt: "2026-12-21T13:10:00Z",
    settledAt: "2026-12-22T12:15:00Z",
  },
  {
    id: "E-107",
    token: "USDC",
    amount: 25000,
    status: "Refunded",
    createdAt: "2026-12-21T15:00:00Z",
    settledAt: "2026-12-22T18:30:00Z",
  },
  {
    id: "E-108",
    token: "EURC",
    amount: 15000,
    status: "Funded",
    createdAt: "2026-12-22T10:00:00Z",
  },
  {
    id: "E-109",
    token: "XLM",
    amount: 500000,
    status: "Disbursed",
    createdAt: "2026-12-23T07:50:00Z",
    settledAt: "2026-12-23T17:45:00Z",
  },
  {
    id: "E-110",
    token: "USDC",
    amount: 90000,
    status: "Disbursed",
    createdAt: "2026-12-24T09:00:00Z",
    settledAt: "2026-12-24T16:10:00Z",
  },
  {
    id: "E-111",
    token: "USDC",
    amount: 30000,
    status: "Disputed",
    createdAt: "2026-12-24T19:30:00Z",
  },
  {
    id: "E-112",
    token: "EURC",
    amount: 22000,
    status: "Disbursed",
    createdAt: "2026-12-25T08:20:00Z",
    settledAt: "2026-12-26T10:00:00Z",
  },
];
