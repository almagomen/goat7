import { all } from "./db.ts";

interface MetricOrder {
  order_number: string;
  trade_type: string | null;
  asset: string | null;
  fiat: string | null;
  amount: string | null;
  price: string | null;
  total_price: string | null;
  status: string | null;
  pay_method: string | null;
  counterpart: string | null;
  payment_status: string | null;
  commission: string | null;
  created_at: string;
  paid_at: string | null;
  released_at: string | null;
  updated_at: string;
}

function num(value: string | null): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}

function statusKey(order: MetricOrder): "completed" | "cancelled" | "pending" {
  const status = String(order.status ?? "").toUpperCase();
  if (status === "4" || status.includes("COMPLETED")) return "completed";
  if (status === "6" || status === "7" || status.includes("CANCEL")) return "cancelled";
  return "pending";
}

function minutesBetween(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const from = new Date(start).getTime();
  const to = new Date(end).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  return (to - from) / 60_000;
}

function average(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

export interface AnalyticsQuery {
  days?: number;
  accountId?: string | null;
  includeCharts?: boolean;
  includeDetails?: boolean;
  includePreviousPeriod?: boolean;
}

export class MetricsService {
  analytics(businessId: string, query: AnalyticsQuery = {}): Record<string, unknown> {
    const days = Math.min(Math.max(query.days ?? 30, 1), 365);
    const end = new Date();
    const start = new Date(end.getTime() - days * 86_400_000);
    const clauses = ["business_id = ?", "created_at >= ?"];
    const params: string[] = [businessId, start.toISOString()];
    if (query.accountId) {
      clauses.push("account_id = ?");
      params.push(query.accountId);
    }
    const orders = all<MetricOrder>(
      `SELECT order_number, trade_type, asset, fiat, amount, price, total_price, status,
              pay_method, counterpart, payment_status, commission, created_at, paid_at,
              released_at, updated_at
         FROM binance_orders
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC`,
      ...params,
    );

    const completed = orders.filter((order) => statusKey(order) === "completed");
    const cancelled = orders.filter((order) => statusKey(order) === "cancelled");
    const pending = orders.filter((order) => statusKey(order) === "pending");

    const volumeAsset = completed.reduce((total, order) => total + num(order.amount), 0);
    const volumeFiat = completed.reduce((total, order) => total + num(order.total_price), 0);
    const buyOrders = completed.filter((order) => String(order.trade_type ?? "").toUpperCase() === "BUY");
    const sellOrders = completed.filter((order) => String(order.trade_type ?? "").toUpperCase() === "SELL");
    const buyVolumeFiat = buyOrders.reduce((total, order) => total + num(order.total_price), 0);
    const sellVolumeFiat = sellOrders.reduce((total, order) => total + num(order.total_price), 0);
    const usdtOrders = completed.filter((order) => String(order.asset ?? "").toUpperCase() === "USDT");
    const usdtVolume = usdtOrders.reduce((total, order) => total + num(order.amount), 0);
    const binanceFeeUsdt = usdtOrders.reduce((total, order) => {
      return String(order.asset ?? "").toUpperCase() === "USDT" ? total + num(order.commission) : total;
    }, 0);

    const payTimes = completed
      .map((order) => minutesBetween(order.created_at, order.paid_at))
      .filter((value): value is number => value !== null);
    const releaseTimes = completed
      .map((order) => minutesBetween(order.paid_at, order.released_at))
      .filter((value): value is number => value !== null);
    const processingTimes = completed
      .map((order) => minutesBetween(order.created_at, order.updated_at))
      .filter((value): value is number => value !== null);

    const assetBuckets = new Map<string, { asset: string; volume: number; fiat: number; orders: number }>();
    const fiatBuckets = new Map<string, { fiat: string; volume: number; orders: number }>();
    const pairBuckets = new Map<string, { asset: string; fiat: string; amount: number; fiatTotal: number }>();
    const volumeByDay = new Map<string, { date: string; volumeAsset: number; volumeFiat: number; orders: number }>();
    const priceByDay = new Map<string, { date: string; amount: number; fiatTotal: number }>();
    for (const order of completed) {
      const asset = String(order.asset ?? "").toUpperCase();
      const fiat = String(order.fiat ?? "").toUpperCase();
      const amount = num(order.amount);
      const fiatTotal = num(order.total_price);
      if (asset) {
        const bucket = assetBuckets.get(asset) ?? { asset, volume: 0, fiat: 0, orders: 0 };
        bucket.volume += amount;
        bucket.fiat += fiatTotal;
        bucket.orders += 1;
        assetBuckets.set(asset, bucket);
      }
      if (fiat) {
        const bucket = fiatBuckets.get(fiat) ?? { fiat, volume: 0, orders: 0 };
        bucket.volume += fiatTotal;
        bucket.orders += 1;
        fiatBuckets.set(fiat, bucket);
      }
      if (asset && fiat) {
        const key = `${asset}:${fiat}`;
        const bucket = pairBuckets.get(key) ?? { asset, fiat, amount: 0, fiatTotal: 0 };
        bucket.amount += amount;
        bucket.fiatTotal += fiatTotal;
        pairBuckets.set(key, bucket);
      }
      const day = dayOf(order.created_at);
      const dayBucket = volumeByDay.get(day) ?? { date: day, volumeAsset: 0, volumeFiat: 0, orders: 0 };
      dayBucket.volumeAsset += amount;
      dayBucket.volumeFiat += fiatTotal;
      dayBucket.orders += 1;
      volumeByDay.set(day, dayBucket);
      const priceBucket = priceByDay.get(day) ?? { date: day, amount: 0, fiatTotal: 0 };
      priceBucket.amount += amount;
      priceBucket.fiatTotal += fiatTotal;
      priceByDay.set(day, priceBucket);
    }

    const clientMap = new Map<
      string,
      {
        counterpart: string;
        orders: number;
        completed: number;
        cancelled: number;
        volumeFiat: number;
        volumeAsset: number;
        lastOrderAt: string;
        firstOrderAt: string;
      }
    >();
    for (const order of orders) {
      const name = (order.counterpart ?? "").trim() || "sin contraparte";
      const bucket = clientMap.get(name) ?? {
        counterpart: name,
        orders: 0,
        completed: 0,
        cancelled: 0,
        volumeFiat: 0,
        volumeAsset: 0,
        lastOrderAt: order.created_at,
        firstOrderAt: order.created_at,
      };
      bucket.orders += 1;
      const key = statusKey(order);
      if (key === "completed") {
        bucket.completed += 1;
        bucket.volumeFiat += num(order.total_price);
        bucket.volumeAsset += num(order.amount);
      } else if (key === "cancelled") {
        bucket.cancelled += 1;
      }
      if (order.created_at > bucket.lastOrderAt) bucket.lastOrderAt = order.created_at;
      if (order.created_at < bucket.firstOrderAt) bucket.firstOrderAt = order.created_at;
      clientMap.set(name, bucket);
    }
    const clients = [...clientMap.values()];
    const returning = clients.filter((client) => client.orders > 1).length;
    const paymentMethods = new Map<string, number>();
    for (const order of completed) {
      const method = (order.pay_method ?? "").trim() || "sin método";
      paymentMethods.set(method, (paymentMethods.get(method) ?? 0) + 1);
    }

    const statusDistribution = [
      { status: "Completadas", count: completed.length, percentage: orders.length ? round(completed.length / orders.length, 4) : 0 },
      { status: "Canceladas", count: cancelled.length, percentage: orders.length ? round(cancelled.length / orders.length, 4) : 0 },
      { status: "Pendientes", count: pending.length, percentage: orders.length ? round(pending.length / orders.length, 4) : 0 },
    ];

    const refs = new Map<string, number>();
    for (const ref of all<{ asset: string; fiat: string; price: string }>(
      "SELECT asset, fiat, price FROM price_refs WHERE business_id = ?",
      businessId,
    )) {
      refs.set(`${ref.asset}:${ref.fiat}`, Number(ref.price));
    }
    let spreadFiat = 0;
    const spreadByFiat = new Map<string, number>();
    for (const order of completed) {
      const ref = refs.get(
        `${String(order.asset ?? "").toUpperCase()}:${String(order.fiat ?? "").toUpperCase()}`,
      );
      if (!ref || !Number.isFinite(ref) || ref <= 0) continue;
      const price = num(order.price);
      const amount = num(order.amount);
      const tradeType = String(order.trade_type ?? "").toUpperCase();
      const spread = tradeType === "BUY" ? (ref - price) * amount : (price - ref) * amount;
      if (!Number.isFinite(spread)) continue;
      spreadFiat += spread;
      const fiat = String(order.fiat ?? "").toUpperCase() || "?";
      spreadByFiat.set(fiat, (spreadByFiat.get(fiat) ?? 0) + spread);
    }

    const analytics: Record<string, unknown> = {
      summary: {
        totalVolumeAsset: round(volumeAsset),
        totalVolumeFiat: round(volumeFiat),
        totalOrders: orders.length,
        completedOrders: completed.length,
        cancelledOrders: cancelled.length,
        pendingOrders: pending.length,
        conversionRate: orders.length ? round(completed.length / orders.length, 4) : 0,
        averageOrderValueAsset: completed.length ? round(volumeAsset / completed.length) : 0,
        averageOrderValueFiat: completed.length ? round(volumeFiat / completed.length) : 0,
        averageProcessingTime: round(average(processingTimes)),
        revenue: {
          totalBuyVolumeFiat: round(buyVolumeFiat),
          totalSellVolumeFiat: round(sellVolumeFiat),
          netRevenue: round(spreadFiat),
          roi: buyVolumeFiat ? round(spreadFiat / buyVolumeFiat, 4) : 0,
          buyOrders: buyOrders.length,
          sellOrders: sellOrders.length,
          revenueByAsset: [...assetBuckets.values()].map((bucket) => ({
            asset: bucket.asset,
            volume: round(bucket.volume),
            fiat: round(bucket.fiat),
            orders: bucket.orders,
          })),
          revenueByFiat: [...fiatBuckets.values()].map((bucket) => ({
            fiat: bucket.fiat,
            volume: round(bucket.volume),
            orders: bucket.orders,
          })),
          spreadByPair: [...pairBuckets.values()].map((bucket) => ({
            pair: `${bucket.asset}/${bucket.fiat}`,
            averagePrice: bucket.amount ? round(bucket.fiatTotal / bucket.amount) : 0,
          })),
          spreadByFiat: [...spreadByFiat.entries()].map(([fiat, value]) => ({
            fiat,
            spread: round(value),
          })),
        },
        usdt: {
          totalVolumeUsdt: round(usdtVolume),
          buyVolumeUsdt: round(
            usdtOrders
              .filter((order) => String(order.trade_type ?? "").toUpperCase() === "BUY")
              .reduce((total, order) => total + num(order.amount), 0),
          ),
          sellVolumeUsdt: round(
            usdtOrders
              .filter((order) => String(order.trade_type ?? "").toUpperCase() === "SELL")
              .reduce((total, order) => total + num(order.amount), 0),
          ),
          averageOrderValueUsdt: usdtOrders.length ? round(usdtVolume / usdtOrders.length) : 0,
          binanceFeeUsdt: round(binanceFeeUsdt, 4),
          netProfitUsdt: round(usdtVolume - binanceFeeUsdt),
          netProfitUnconvertedFiats: [],
          coverage: { valued: usdtOrders.length, missing: completed.length - usdtOrders.length },
          previousPeriod: { totalVolumeUsdt: 0, volumeChange: 0 },
        },
        volumeByAssetSummary: [...assetBuckets.values()].map((bucket) => ({
          asset: bucket.asset,
          volume: round(bucket.volume),
          fiat: round(bucket.fiat),
          orders: bucket.orders,
        })),
        volumeByFiatSummary: [...fiatBuckets.values()].map((bucket) => ({
          fiat: bucket.fiat,
          volume: round(bucket.volume),
          orders: bucket.orders,
        })),
        volumeByAssetSummaryBuy: [],
        volumeByAssetSummarySell: [],
        volumeByFiatSummaryBuy: [],
        volumeByFiatSummarySell: [],
        previousPeriod: {
          totalVolumeAsset: 0,
          totalVolumeFiat: 0,
          totalOrders: 0,
          volumeAssetChange: 0,
          volumeFiatChange: 0,
          ordersChange: 0,
          revenueChange: 0,
        },
      },
      pricing: {
        averagePriceByPair: [...pairBuckets.values()].map((bucket) => ({
          pair: `${bucket.asset}/${bucket.fiat}`,
          asset: bucket.asset,
          fiat: bucket.fiat,
          averagePrice: bucket.amount ? round(bucket.fiatTotal / bucket.amount) : 0,
          volumeAsset: round(bucket.amount),
        })),
        averagePrice: volumeAsset ? round(volumeFiat / volumeAsset) : 0,
        priceRange: {
          min: completed.length ? Math.min(...completed.map((order) => num(order.price))) : 0,
          max: completed.length ? Math.max(...completed.map((order) => num(order.price))) : 0,
        },
        weightedAveragePrice: volumeAsset ? round(volumeFiat / volumeAsset) : 0,
        mostCommonPrice: completed.length ? round(average(completed.map((order) => num(order.price)))) : 0,
      },
      volume: {
        totalAsset: round(volumeAsset),
        totalFiat: round(volumeFiat),
        volumeByAsset: [...assetBuckets.values()].map((bucket) => ({
          asset: bucket.asset,
          volume: round(bucket.volume),
          fiat: round(bucket.fiat),
          orders: bucket.orders,
        })),
        volumeByFiat: [...fiatBuckets.values()].map((bucket) => ({
          fiat: bucket.fiat,
          volume: round(bucket.volume),
          orders: bucket.orders,
        })),
        volumeByPeriod: [...volumeByDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
        volumeByTradeType: [
          {
            tradeType: "BUY",
            volumeAsset: round(buyOrders.reduce((total, order) => total + num(order.amount), 0)),
            volumeFiat: round(buyVolumeFiat),
            percentage: volumeFiat ? round(buyVolumeFiat / volumeFiat, 4) : 0,
          },
          {
            tradeType: "SELL",
            volumeAsset: round(sellOrders.reduce((total, order) => total + num(order.amount), 0)),
            volumeFiat: round(sellVolumeFiat),
            percentage: volumeFiat ? round(sellVolumeFiat / volumeFiat, 4) : 0,
          },
        ],
        revenueByPeriod: [],
      },
      efficiency: {
        averagePayTime: round(average(payTimes)),
        averageReleaseTime: round(average(releaseTimes)),
        fastestOrder: processingTimes.length ? round(Math.min(...processingTimes)) : 0,
        slowestOrder: processingTimes.length ? round(Math.max(...processingTimes)) : 0,
        botEfficiency: completed.length
          ? round(
              completed.filter((order) => order.payment_status === "paid").length / completed.length,
              4,
            )
          : 0,
      },
      clients: {
        totalClients: clients.length,
        newClients: clients.filter((client) => client.orders === 1).length,
        returningClients: returning,
        topClients: clients
          .slice()
          .sort((a, b) => b.volumeFiat - a.volumeFiat)
          .slice(0, 10)
          .map((client) => ({
            counterpart: client.counterpart,
            orders: client.orders,
            completed: client.completed,
            cancelled: client.cancelled,
            volumeFiat: round(client.volumeFiat),
            volumeAsset: round(client.volumeAsset),
            lastOrderAt: client.lastOrderAt,
          })),
        paymentMethodBreakdown: [...paymentMethods.entries()].map(([method, count]) => ({
          method,
          count,
          percentage: completed.length ? round(count / completed.length, 4) : 0,
        })),
      },
      metadata: {
        queryParams: {
          days,
          accountId: query.accountId ?? null,
          includeDetails: query.includeDetails ?? false,
          includeCharts: query.includeCharts ?? true,
          includePreviousPeriod: query.includePreviousPeriod ?? true,
        },
        generatedAt: new Date().toISOString(),
        dataRange: { start: start.toISOString(), end: end.toISOString() },
        totalRecords: orders.length,
        accountsQueried: query.accountId ? [query.accountId] : [],
      },
    };
    if (query.includeCharts !== false) {
      analytics.charts = {
        volumeChart: [...volumeByDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
        statusDistribution,
        priceChart: [...priceByDay.values()]
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((bucket) => ({
            date: bucket.date,
            averagePrice: bucket.amount ? round(bucket.fiatTotal / bucket.amount) : 0,
          })),
      };
    }
    return analytics;
  }

  clients(businessId: string, days = 90): Array<Record<string, unknown>> {
    const since = new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString();
    const rows = all<MetricOrder>(
      `SELECT order_number, trade_type, asset, fiat, amount, price, total_price, status,
              pay_method, counterpart, payment_status, commission, created_at, paid_at,
              released_at, updated_at
         FROM binance_orders
        WHERE business_id = ? AND created_at >= ?
        ORDER BY created_at DESC`,
      businessId,
      since,
    );
    const buckets = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const name = (row.counterpart ?? "").trim() || "sin contraparte";
      const bucket = buckets.get(name) ?? {
        counterpart: name,
        orders: 0,
        completed: 0,
        cancelled: 0,
        volumeFiat: 0,
        volumeAsset: 0,
        firstOrderAt: row.created_at,
        lastOrderAt: row.created_at,
        lastOrderNumber: row.order_number,
      };
      bucket.orders = Number(bucket.orders) + 1;
      const key = statusKey(row);
      if (key === "completed") {
        bucket.completed = Number(bucket.completed) + 1;
        bucket.volumeFiat = Number(bucket.volumeFiat) + num(row.total_price);
        bucket.volumeAsset = Number(bucket.volumeAsset) + num(row.amount);
      } else if (key === "cancelled") {
        bucket.cancelled = Number(bucket.cancelled) + 1;
      }
      if (String(row.created_at) > String(bucket.lastOrderAt)) {
        bucket.lastOrderAt = row.created_at;
        bucket.lastOrderNumber = row.order_number;
      }
      if (String(row.created_at) < String(bucket.firstOrderAt)) {
        bucket.firstOrderAt = row.created_at;
      }
      buckets.set(name, bucket);
    }
    return [...buckets.values()]
      .map((bucket) => ({
        ...bucket,
        volumeFiat: round(Number(bucket.volumeFiat)),
        volumeAsset: round(Number(bucket.volumeAsset)),
      }))
      .sort((a, b) => Number(b.volumeFiat) - Number(a.volumeFiat));
  }
}

export const metricsService = new MetricsService();
