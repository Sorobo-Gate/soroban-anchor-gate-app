"use client";

import React from "react";
import { Coins, History, Lock, Scale } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { DesktopNav, MobileNav } from "@/components/MobileNav";
import { SorobanAnchorLogo } from "@/components/Logo";
import {
  DEFAULT_TOKEN_PRICES_USD,
  SAMPLE_ANALYTICS_ESCROWS,
  buildBarGeometry,
  buildDonutGeometry,
  computeCurrencyDistribution,
  computeDailySettlementVolume,
  computeMetrics,
  formatCompactUsd,
  formatSharePercent,
  formatTokenAmount,
  formatUsd,
  latestRecordDate,
  type AnalyticsEscrow,
  type CurrencySlice,
  type DailyVolumePoint,
} from "@/lib/analytics";

export interface DonutChartProps {
  slices: readonly CurrencySlice[];
  totalUsd: number;
}

/**
 * SVG donut chart for the active currency distribution. Renders a text legend
 * with token amounts, USD values, and percentage shares for accessibility.
 */
export function DonutChart({ slices, totalUsd }: DonutChartProps) {
  if (slices.length === 0) {
    return (
      <div
        role="status"
        data-testid="currency-donut-empty"
        className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground"
      >
        No active escrow balances to chart yet.
      </div>
    );
  }

  const radius = 70;
  const strokeWidth = 26;
  const geometry = buildDonutGeometry(slices, radius);
  const description = slices
    .map((slice) => `${slice.token} ${formatSharePercent(slice.share)} (${formatUsd(slice.usdValue)})`)
    .join(", ");

  return (
    <div
      data-testid="currency-donut"
      className="flex flex-col sm:flex-row items-center gap-6"
    >
      <svg
        viewBox="0 0 200 200"
        role="img"
        aria-label={`Currency distribution donut chart: ${description}`}
        className="h-48 w-48 shrink-0"
      >
        <title>Currency distribution</title>
        <g transform="rotate(-90 100 100)">
          {geometry.segments.map((segment) => (
            <circle
              key={segment.token}
              data-testid={`donut-segment-${segment.token}`}
              cx="100"
              cy="100"
              r={radius}
              fill="none"
              stroke={segment.color}
              strokeWidth={strokeWidth}
              strokeDasharray={`${segment.dashLength} ${segment.gapLength}`}
              strokeDashoffset={-segment.offset}
            />
          ))}
        </g>
        <text
          x="100"
          y="94"
          textAnchor="middle"
          fontSize="10"
          fill="#94a3b8"
          fontFamily="monospace"
        >
          TVL
        </text>
        <text x="100" y="112" textAnchor="middle" fontSize="14" fontWeight="600" fill="#f8fafc">
          {formatCompactUsd(totalUsd)}
        </text>
      </svg>

      <ul className="w-full space-y-2" aria-label="Currency distribution legend">
        {slices.map((slice) => (
          <li
            key={slice.token}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3 py-2 text-xs"
          >
            <span className="flex items-center gap-2 font-semibold text-foreground">
              <span
                className="h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: slice.color }}
                aria-hidden="true"
              />
              {slice.token}
            </span>
            <span className="font-mono text-muted-foreground">
              {formatTokenAmount(slice.amount)} · {formatUsd(slice.usdValue)} ·{" "}
              {formatSharePercent(slice.share)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface DailyVolumeBarChartProps {
  points: readonly DailyVolumePoint[];
  width?: number;
  height?: number;
}

/** SVG bar chart for daily settlement volume over the selected window. */
export function DailyVolumeBarChart({
  points,
  width = 560,
  height = 220,
}: DailyVolumeBarChartProps) {
  if (points.length === 0) {
    return (
      <div
        role="status"
        data-testid="daily-volume-chart-empty"
        className="rounded-xl border border-dashed border-border p-8 text-center text-xs text-muted-foreground"
      >
        No settlement activity in this period.
      </div>
    );
  }

  const geometry = buildBarGeometry(points, width, height);
  const description = points
    .map((point) => `${point.label}: ${formatUsd(point.volumeUsd)}`)
    .join(", ");

  return (
    <div data-testid="daily-volume-chart" className="w-full overflow-x-auto">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Daily settlement volume bar chart: ${description}`}
        className="h-56 w-full"
      >
        <title>Daily settlement volume</title>
        {[0, 0.5, 1].map((fraction) => {
          const y = geometry.plotBottom - fraction * (geometry.plotBottom - geometry.plotTop);
          return (
            <g key={fraction}>
              <line
                x1={geometry.plotLeft}
                x2={geometry.plotRight}
                y1={y}
                y2={y}
                stroke="#18283f"
                strokeWidth="1"
              />
              <text
                x={geometry.plotLeft - 6}
                y={y + 3}
                textAnchor="end"
                fontSize="9"
                fill="#94a3b8"
              >
                {formatCompactUsd(geometry.maxVolumeUsd * fraction)}
              </text>
            </g>
          );
        })}
        {geometry.bars.map((bar) => (
          <g key={bar.date} data-testid={`volume-bar-${bar.date}`}>
            <title>{`${bar.label}: ${formatUsd(bar.volumeUsd)} (${bar.count} settled)`}</title>
            <rect
              x={bar.x}
              y={bar.y}
              width={bar.width}
              height={Math.max(0, bar.height)}
              rx="3"
              fill="#38bdf8"
            />
            <text
              x={bar.x + bar.width / 2}
              y={geometry.plotBottom + 14}
              textAnchor="middle"
              fontSize="9"
              fill="#94a3b8"
            >
              {bar.label}
            </text>
            {bar.volumeUsd > 0 && (
              <text
                x={bar.x + bar.width / 2}
                y={Math.max(geometry.plotTop, bar.y - 4)}
                textAnchor="middle"
                fontSize="8"
                fill="#f8fafc"
              >
                {formatCompactUsd(bar.volumeUsd)}
              </text>
            )}
          </g>
        ))}
      </svg>
      {geometry.maxVolumeUsd === 0 && (
        <p className="text-xs text-muted-foreground" role="status">
          No settled escrows in this period.
        </p>
      )}
    </div>
  );
}

export interface AnalyticsDashboardProps {
  records?: readonly AnalyticsEscrow[];
  prices?: Readonly<Record<string, number>>;
  days?: number;
  /** End date (inclusive) for the daily settlement chart. Defaults to the newest record date. */
  referenceDate?: Date | string;
}

/** Overview dashboard: metric cards, currency distribution donut, settlement bar chart. */
export function AnalyticsDashboard({
  records = SAMPLE_ANALYTICS_ESCROWS,
  prices = DEFAULT_TOKEN_PRICES_USD,
  days = 7,
  referenceDate,
}: AnalyticsDashboardProps) {
  const metrics = computeMetrics(records, prices);
  const distribution = computeCurrencyDistribution(records, prices);
  const reference = referenceDate ?? latestRecordDate(records) ?? new Date();
  const dailyVolume = computeDailySettlementVolume(records, days, reference, prices);

  return (
    <div className="space-y-6" data-testid="analytics-dashboard">
      <section aria-label="Platform metrics" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card data-testid="metric-tvl">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription className="text-xs font-semibold uppercase tracking-wider">
              TVL (USD equivalent)
            </CardDescription>
            <Lock className="h-4 w-4 text-primary" aria-hidden="true" />
          </CardHeader>
          <CardContent className="pt-4">
            <p className="text-2xl font-bold text-foreground">{formatUsd(metrics.tvlUsd)}</p>
            <p className="mt-1 text-xs text-muted-foreground">Locked in active escrows</p>
          </CardContent>
        </Card>

        <Card data-testid="metric-volume">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription className="text-xs font-semibold uppercase tracking-wider">
              Total Volume
            </CardDescription>
            <Coins className="h-4 w-4 text-primary" aria-hidden="true" />
          </CardHeader>
          <CardContent className="pt-4">
            <p className="text-2xl font-bold text-foreground">
              {formatUsd(metrics.totalVolumeUsd)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {metrics.totalEscrows} escrow{metrics.totalEscrows === 1 ? "" : "s"} created
            </p>
          </CardContent>
        </Card>

        <Card data-testid="metric-active">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription className="text-xs font-semibold uppercase tracking-wider">
              Active Escrows
            </CardDescription>
            <History className="h-4 w-4 text-primary" aria-hidden="true" />
          </CardHeader>
          <CardContent className="pt-4">
            <p className="text-2xl font-bold text-foreground">{metrics.activeEscrows}</p>
            <p className="mt-1 text-xs text-muted-foreground">Funded or disputed</p>
          </CardContent>
        </Card>

        <Card data-testid="metric-resolved">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardDescription className="text-xs font-semibold uppercase tracking-wider">
              Total Escrows Resolved
            </CardDescription>
            <Scale className="h-4 w-4 text-primary" aria-hidden="true" />
          </CardHeader>
          <CardContent className="pt-4">
            <p className="text-2xl font-bold text-foreground">{metrics.resolvedEscrows}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatUsd(metrics.settledVolumeUsd)} settled
            </p>
          </CardContent>
        </Card>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card data-testid="currency-distribution-card">
          <CardHeader>
            <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">
              Currency Distribution
            </h2>
            <CardDescription>
              Share of active escrow value (TVL) by settlement currency.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DonutChart slices={distribution} totalUsd={metrics.tvlUsd} />
          </CardContent>
        </Card>

        <Card data-testid="daily-settlement-card">
          <CardHeader>
            <h2 className="text-base font-semibold leading-none tracking-tight text-foreground">
              Daily Settlement Volume
            </h2>
            <CardDescription>
              USD volume of disbursed and refunded escrows over the last {days} days.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DailyVolumeBarChart points={dailyVolume} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default function AnalyticsPage() {
  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-border/80 bg-card/60 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <MobileNav brand={<SorobanAnchorLogo size={32} />} />
            <SorobanAnchorLogo size={36} showSubtitle={false} />
          </div>
          <DesktopNav />
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="max-w-6xl mx-auto px-4 sm:px-6 py-8 space-y-6 w-full flex-1"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">Platform Analytics</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Cumulative escrow volume, locked value, and settlement activity.
            </p>
          </div>
          <span
            data-testid="analytics-demo-badge"
            className="rounded-full border border-border bg-secondary px-2.5 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wide text-secondary-foreground"
          >
            Demo · sample data
          </span>
        </div>

        <AnalyticsDashboard />
      </main>
    </div>
  );
}
