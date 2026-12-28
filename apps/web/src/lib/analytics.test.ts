import assert from "node:assert";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import AnalyticsPage, {
  AnalyticsDashboard,
  DailyVolumeBarChart,
  DonutChart,
} from "../app/analytics/page";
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
  toUsdValue,
  type AnalyticsEscrow,
  type CurrencySlice,
} from "./analytics";

const RECORDS: AnalyticsEscrow[] = [
  { id: "1", token: "USDC", amount: 1000, status: "Funded", createdAt: "2026-12-20T10:00:00Z" },
  { id: "2", token: "XLM", amount: 5000, status: "Funded", createdAt: "2026-12-21T10:00:00Z" },
  { id: "3", token: "USDC", amount: 2000, status: "Disbursed", createdAt: "2026-12-22T10:00:00Z", settledAt: "2026-12-24T10:00:00Z" },
  { id: "4", token: "EURC", amount: 100, status: "Funded", createdAt: "2026-12-22T12:00:00Z" },
  { id: "5", token: "USDC", amount: 400, status: "Refunded", createdAt: "2026-12-23T10:00:00Z", settledAt: "2026-12-25T10:00:00Z" },
  { id: "6", token: "USDC", amount: 100, status: "Disputed", createdAt: "2026-12-26T10:00:00Z" },
];

describe("analytics metrics calculations", () => {
  test("computes TVL, total volume, active and resolved counts", () => {
    const metrics = computeMetrics(RECORDS);
    // TVL = USDC 1,000 + XLM 5,000*0.1 + EURC 100*1.1 + disputed USDC 100 = 1,710
    assert.strictEqual(metrics.tvlUsd, 1710);
    // Total volume = 1000 + 500 + 2000 + 110 + 400 + 100 = 4,110
    assert.strictEqual(metrics.totalVolumeUsd, 4110);
    assert.strictEqual(metrics.activeEscrows, 4);
    assert.strictEqual(metrics.resolvedEscrows, 2);
    assert.strictEqual(metrics.totalEscrows, 6);
    assert.strictEqual(metrics.settledVolumeUsd, 2400);
  });

  test("returns zeros for an empty dataset", () => {
    assert.deepStrictEqual(computeMetrics([]), {
      tvlUsd: 0,
      totalVolumeUsd: 0,
      activeEscrows: 0,
      resolvedEscrows: 0,
      totalEscrows: 0,
      settledVolumeUsd: 0,
    });
  });

  test("ignores negative, non-finite, and unknown-token values", () => {
    const dirty: AnalyticsEscrow[] = [
      { id: "a", token: "USDC", amount: 100, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
      { id: "b", token: "USDC", amount: -50, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
      { id: "c", token: "XLM", amount: Number.NaN, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
      { id: "d", token: "UNKNOWN", amount: 999, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
    ];
    const metrics = computeMetrics(dirty);
    assert.strictEqual(metrics.tvlUsd, 100);
    assert.strictEqual(metrics.totalVolumeUsd, 100);
    assert.strictEqual(metrics.activeEscrows, 4);
  });

  test("uses custom prices and falls back to default table", () => {
    assert.strictEqual(toUsdValue(100, "XLM"), 10);
    assert.strictEqual(toUsdValue(100, "XLM", { XLM: 0.5 }), 50);
    assert.strictEqual(toUsdValue(100, "UNKNOWN"), 0);
    const metrics = computeMetrics(
      [{ id: "1", token: "USDC", amount: 100, status: "Funded", createdAt: "2026-12-26T00:00:00Z" }],
      { USDC: 2 }
    );
    assert.strictEqual(metrics.tvlUsd, 200);
  });
});

describe("currency distribution", () => {
  test("aggregates active escrows by token, sorted by USD value", () => {
    const distribution = computeCurrencyDistribution(RECORDS);
    assert.strictEqual(distribution.length, 3);
    assert.deepStrictEqual(
      distribution.map((slice) => slice.token),
      ["USDC", "XLM", "EURC"]
    );
    assert.strictEqual(distribution[0].amount, 1100);
    assert.strictEqual(distribution[0].usdValue, 1100);
    assert.strictEqual(distribution[1].amount, 5000);
    assert.strictEqual(distribution[1].usdValue, 500);
    assert.strictEqual(distribution[2].amount, 100);
    assert.strictEqual(distribution[2].usdValue, 110);
    assert.ok(Math.abs(distribution.reduce((sum, slice) => sum + slice.share, 0) - 1) < 1e-9);
    assert.strictEqual(distribution[0].color, "#0284c7");
  });

  test("supports a status override and returns an empty list when nothing matches", () => {
    const settled = computeCurrencyDistribution(RECORDS, DEFAULT_TOKEN_PRICES_USD, ["Disbursed"]);
    assert.strictEqual(settled.length, 1);
    assert.strictEqual(settled[0].token, "USDC");
    assert.strictEqual(settled[0].amount, 2000);
    assert.strictEqual(settled[0].share, 1);

    assert.deepStrictEqual(computeCurrencyDistribution([]), []);
    const zeroPrices = computeCurrencyDistribution(RECORDS, { USDC: 0, XLM: 0, EURC: 0 });
    assert.strictEqual(zeroPrices.length, 3);
    assert.strictEqual(zeroPrices[0].token, "XLM");
    assert.ok(zeroPrices.every((slice) => slice.usdValue === 0));
  });

  test("splits by token amount when all USD prices are zero", () => {
    const records: AnalyticsEscrow[] = [
      { id: "1", token: "AAA", amount: 30, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
      { id: "2", token: "BBB", amount: 10, status: "Funded", createdAt: "2026-12-26T00:00:00Z" },
    ];
    const distribution = computeCurrencyDistribution(records, { AAA: 0, BBB: 0 });
    assert.strictEqual(distribution[0].token, "AAA");
    assert.strictEqual(distribution[0].share, 0.75);
    assert.strictEqual(distribution[1].share, 0.25);
  });
});

describe("daily settlement volume", () => {
  const REFERENCE = "2026-12-26T12:00:00Z";
  const SETTLEMENTS: AnalyticsEscrow[] = [
    { id: "a", token: "USDC", amount: 500, status: "Disbursed", createdAt: "2026-12-24T09:00:00Z", settledAt: "2026-12-24T10:00:00Z" },
    { id: "b", token: "USDC", amount: 250, status: "Disbursed", createdAt: "2026-12-25T23:59:00Z" },
    { id: "c", token: "XLM", amount: 1000, status: "Refunded", createdAt: "2026-12-26T01:00:00Z", settledAt: "2026-12-26T01:00:00Z" },
    { id: "d", token: "USDC", amount: 999, status: "Funded", createdAt: "2026-12-26T01:00:00Z" },
    { id: "e", token: "USDC", amount: 100, status: "Disbursed", createdAt: "2026-12-20T01:00:00Z", settledAt: "2026-12-23T23:00:00Z" },
    { id: "f", token: "USDC", amount: 100, status: "Disbursed", createdAt: "not-a-date" },
  ];

  test("buckets settled volume by UTC day, oldest first", () => {
    const points = computeDailySettlementVolume(SETTLEMENTS, 3, REFERENCE);
    assert.strictEqual(points.length, 3);
    assert.deepStrictEqual(
      points.map((point) => point.date),
      ["2026-12-24", "2026-12-25", "2026-12-26"]
    );
    assert.deepStrictEqual(
      points.map((point) => point.label),
      ["Dec 24", "Dec 25", "Dec 26"]
    );
    assert.deepStrictEqual(
      points.map((point) => point.volumeUsd),
      [500, 250, 100]
    );
    assert.deepStrictEqual(
      points.map((point) => point.count),
      [1, 1, 1]
    );
  });

  test("clamps day windows, handles empty data, and tolerates bad reference dates", () => {
    const oneDay = computeDailySettlementVolume(SETTLEMENTS, 0, REFERENCE);
    assert.strictEqual(oneDay.length, 1);
    assert.strictEqual(oneDay[0].date, "2026-12-26");

    const clamped = computeDailySettlementVolume([], 500, REFERENCE);
    assert.strictEqual(clamped.length, 90);
    assert.ok(clamped.every((point) => point.volumeUsd === 0));

    const safeRef = computeDailySettlementVolume([], 2, "invalid-date");
    assert.strictEqual(safeRef.length, 2);
  });
});

describe("chart geometry", () => {
  test("builds donut stroke segments with cumulative offsets", () => {
    const slices: CurrencySlice[] = [
      { token: "USDC", amount: 50, usdValue: 50, share: 0.5, color: "#1" },
      { token: "XLM", amount: 30, usdValue: 30, share: 0.3, color: "#2" },
      { token: "EURC", amount: 20, usdValue: 20, share: 0.2, color: "#3" },
    ];
    const radius = 10;
    const circumference = 2 * Math.PI * radius;
    const geometry = buildDonutGeometry(slices, radius);
    assert.ok(Math.abs(geometry.circumference - circumference) < 1e-9);
    assert.strictEqual(geometry.segments.length, 3);
    assert.ok(Math.abs(geometry.segments[0].dashLength - circumference * 0.5) < 1e-9);
    assert.strictEqual(geometry.segments[0].offset, 0);
    assert.ok(Math.abs(geometry.segments[1].offset - circumference * 0.5) < 1e-9);
    assert.ok(Math.abs(geometry.segments[2].offset - circumference * 0.8) < 1e-9);
    assert.ok(Math.abs(geometry.segments[0].gapLength - circumference * 0.5) < 1e-9);
  });

  test("handles empty, invalid, and over-100-percent shares", () => {
    assert.deepStrictEqual(buildDonutGeometry([], 10).segments, []);
    const invalid = buildDonutGeometry(
      [{ token: "X", amount: 1, usdValue: 1, share: Number.NaN, color: "#1" }],
      -5
    );
    assert.strictEqual(invalid.circumference, 0);
    assert.strictEqual(invalid.segments[0].dashLength, 0);

    const over = buildDonutGeometry(
      [
        { token: "A", amount: 1, usdValue: 1, share: 0.8, color: "#1" },
        { token: "B", amount: 1, usdValue: 1, share: 0.8, color: "#2" },
      ],
      10
    );
    assert.ok(over.segments[1].offset <= over.circumference + 1e-9);
  });

  test("builds bar layout with scaled heights and spacing", () => {
    const points = [
      { date: "2026-12-24", label: "Dec 24", volumeUsd: 0, count: 0 },
      { date: "2026-12-25", label: "Dec 25", volumeUsd: 100, count: 2 },
      { date: "2026-12-26", label: "Dec 26", volumeUsd: 50, count: 1 },
    ];
    const geometry = buildBarGeometry(points, 300, 100, {
      left: 50,
      right: 10,
      top: 10,
      bottom: 20,
    });
    assert.strictEqual(geometry.maxVolumeUsd, 100);
    assert.strictEqual(geometry.plotLeft, 50);
    assert.strictEqual(geometry.plotRight, 290);
    assert.strictEqual(geometry.plotTop, 10);
    assert.strictEqual(geometry.plotBottom, 80);
    assert.strictEqual(geometry.bars.length, 3);

    assert.strictEqual(geometry.bars[0].height, 0);
    assert.strictEqual(geometry.bars[0].y, 80);
    assert.strictEqual(geometry.bars[1].height, 70);
    assert.strictEqual(geometry.bars[1].y, 10);
    assert.strictEqual(geometry.bars[2].height, 35);
    assert.strictEqual(geometry.bars[2].y, 45);
    assert.ok(Math.abs(geometry.bars[0].x - 66) < 1e-9);
    assert.ok(Math.abs(geometry.bars[1].x - 146) < 1e-9);
  });

  test("handles empty, zero-volume, and degenerate dimensions", () => {
    assert.deepStrictEqual(buildBarGeometry([], 300, 100).bars, []);
    const zeros = buildBarGeometry(
      [
        { date: "2026-12-24", label: "Dec 24", volumeUsd: 0, count: 0 },
        { date: "2026-12-25", label: "Dec 25", volumeUsd: -5, count: 0 },
      ],
      300,
      100
    );
    assert.strictEqual(zeros.maxVolumeUsd, 0);
    assert.ok(zeros.bars.every((bar) => bar.height === 0 && bar.y === zeros.baselineY));
    assert.deepStrictEqual(buildBarGeometry([], 0, 0).bars, []);
    assert.deepStrictEqual(buildBarGeometry([], Number.NaN, Number.NaN).bars, []);
  });
});

describe("analytics formatting helpers", () => {
  test("formats currency, compact currency, token amounts, and shares", () => {
    assert.strictEqual(formatUsd(1234.5), "$1,234.50");
    assert.strictEqual(formatUsd(Number.NaN), "$0.00");
    assert.strictEqual(formatSharePercent(0.1234), "12.3%");
    assert.strictEqual(formatSharePercent(2), "100.0%");
    assert.strictEqual(formatSharePercent(Number.NaN), "0.0%");
    assert.strictEqual(formatTokenAmount(1234.5), "1,234.5");
    assert.ok(formatCompactUsd(1500).includes("$"));
  });

  test("finds the latest record date and handles empty data", () => {
    assert.strictEqual(latestRecordDate(RECORDS), "2026-12-26T10:00:00.000Z");
    assert.strictEqual(latestRecordDate([]), null);
  });
});

describe("analytics chart and page rendering", () => {
  test("renders donut chart segments and legend", () => {
    const slices = computeCurrencyDistribution(RECORDS);
    const html = renderToStaticMarkup(
      React.createElement(DonutChart, { slices, totalUsd: computeMetrics(RECORDS).tvlUsd })
    );
    assert.ok(html.includes('data-testid="currency-donut"'));
    assert.ok(html.includes('role="img"'));
    assert.ok(html.includes("Currency distribution donut chart"));
    assert.strictEqual((html.match(/data-testid="donut-segment-/g) ?? []).length, 3);
    assert.ok(html.includes("stroke-dasharray"));
    assert.ok(html.includes("USDC"));
    assert.ok(html.includes("XLM"));
    assert.ok(html.includes("EURC"));
    assert.ok(html.includes(formatCompactUsd(1710)));
  });

  test("renders an empty donut state", () => {
    const html = renderToStaticMarkup(
      React.createElement(DonutChart, { slices: [], totalUsd: 0 })
    );
    assert.ok(html.includes('data-testid="currency-donut-empty"'));
    assert.ok(html.includes("No active escrow balances"));
  });

  test("renders daily volume bars and empty states", () => {
    const points = computeDailySettlementVolume(RECORDS, 4, "2026-12-26T12:00:00Z");
    const html = renderToStaticMarkup(React.createElement(DailyVolumeBarChart, { points }));
    assert.ok(html.includes('data-testid="daily-volume-chart"'));
    assert.ok(html.includes("Daily settlement volume bar chart"));
    assert.strictEqual((html.match(/data-testid="volume-bar-/g) ?? []).length, 4);
    assert.strictEqual((html.match(/<rect /g) ?? []).length, 4);

    const empty = renderToStaticMarkup(
      React.createElement(DailyVolumeBarChart, { points: [] })
    );
    assert.ok(empty.includes('data-testid="daily-volume-chart-empty"'));
  });

  test("renders analytics dashboard metrics for sample and empty datasets", () => {
    const html = renderToStaticMarkup(React.createElement(AnalyticsDashboard));
    const metrics = computeMetrics(SAMPLE_ANALYTICS_ESCROWS);
    assert.ok(html.includes('data-testid="metric-tvl"'));
    assert.ok(html.includes('data-testid="metric-volume"'));
    assert.ok(html.includes('data-testid="metric-active"'));
    assert.ok(html.includes('data-testid="metric-resolved"'));
    assert.ok(html.includes("TVL (USD equivalent)"));
    assert.ok(html.includes("Total Volume"));
    assert.ok(html.includes("Active Escrows"));
    assert.ok(html.includes("Total Escrows Resolved"));
    assert.ok(html.includes(formatUsd(metrics.tvlUsd)));
    assert.ok(html.includes(formatUsd(metrics.totalVolumeUsd)));
    assert.ok(html.includes('data-testid="currency-distribution-card"'));
    assert.ok(html.includes('data-testid="daily-settlement-card"'));
    assert.strictEqual((html.match(/data-testid="volume-bar-/g) ?? []).length, 7);

    const empty = renderToStaticMarkup(
      React.createElement(AnalyticsDashboard, { records: [] })
    );
    assert.ok(empty.includes('data-testid="currency-donut-empty"'));
    assert.ok(empty.includes("No settled escrows in this period."));
    assert.ok(empty.includes("$0.00"));
  });

  test("renders the analytics page heading, badge, and charts", () => {
    const html = renderToStaticMarkup(React.createElement(AnalyticsPage));
    assert.ok(html.includes("Platform Analytics"));
    assert.ok(html.includes('data-testid="analytics-demo-badge"'));
    assert.ok(html.includes('data-testid="analytics-dashboard"'));
    assert.ok(html.includes('data-testid="currency-donut"'));
    assert.ok(html.includes('data-testid="daily-volume-chart"'));
  });
});
