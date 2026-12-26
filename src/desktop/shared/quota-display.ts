import type { SubscriptionReading } from './subscription-ledger-types.ts';

/** Keep every window/model separately: a weekly reading must not hide the rolling window. */
export function latestQuotaReadings(readings: readonly SubscriptionReading[]): SubscriptionReading[] {
  const byWindow = new Map<string, SubscriptionReading[]>();
  for (const row of readings) {
    if (row.unit === 'USD' || row.unit === 'INR' || !Number.isFinite(Date.parse(row.observedAt))) continue;
    const key = JSON.stringify([row.subscriptionId,row.metricLabel,row.windowLabel,row.model??'',row.agent??'',row.unit]);
    const group=byWindow.get(key)??[];
    group.push(row);byWindow.set(key,group);
  }
  const result:SubscriptionReading[]=[];
  for(const group of byWindow.values()){
    group.sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
    const first=group[0]!;
    const tied=group.filter(r=>Date.parse(r.observedAt)===Date.parse(first.observedAt));
    if(tied.some(r=>r.value!==first.value||r.measure!==first.measure||r.limit!==first.limit||r.resetAt!==first.resetAt))continue;
    result.push(first);
  }
  return result.sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
}
export function quotaResetLabel(resetAt: string | undefined, now: number): string {
  if (!resetAt || !Number.isFinite(Date.parse(resetAt))) return 'Reset not reported';
  const remaining = Date.parse(resetAt) - now;
  if (remaining <= 0) return 'Reset passed; refresh required';
  const minutes = Math.ceil(remaining / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return 'Resets in ' + (days ? days + 'd ' : '') + (hours ? hours + 'h ' : '') + (minutes % 60) + 'm';
}

export function formatCooldownDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 && h === 0) parts.push(`${s}s`);
  return parts.join(' ') || '0s';
}

export interface QuotaForecast {
  readonly velocityPerHour: number;
  readonly unit: string;
  readonly estimatedExhaustionAt?: string;
  readonly sampleCount: number;
}

const usedPctOrAmount = (r: SubscriptionReading): { used: number; max: number } | null => {
  if (r.unit === 'percent') {
    const used = r.measure === 'used' ? r.value : 100 - r.value;
    return { used, max: 100 };
  }
  if (r.limit !== undefined && r.limit > 0) {
    const used = r.measure === 'used' ? r.value : r.limit - r.value;
    return { used, max: r.limit };
  }
  return null;
};

/**
 * Computes consumption velocity and an estimated exhaustion time for a single
 * compatible window series. Never mixes incompatible windows or reset cycles,
 * and returns null when fewer than 2 compatible readings exist.
 */
export function computeQuotaForecast(
  readings: readonly SubscriptionReading[],
  target: SubscriptionReading,
  now: number,
): QuotaForecast | null {
  if (target.unit === 'USD' || target.unit === 'INR') return null;
  const reset = Date.parse(target.resetAt ?? '');
  const targetStamp=Date.parse(target.observedAt);
  if (!Number.isFinite(now)||!Number.isFinite(reset)||reset<=now||!Number.isFinite(targetStamp)||targetStamp>now) return null;

  const series = readings
    .filter(
      (r) =>
        r.subscriptionId === target.subscriptionId &&
        r.metricLabel === target.metricLabel &&
        r.windowLabel === target.windowLabel &&
        r.unit === target.unit &&
        (r.model ?? '') === (target.model ?? '') &&
        (r.agent ?? '') === (target.agent ?? '') &&
        (r.resetAt ?? '') === (target.resetAt ?? ''),
    )
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));

  if (series.length < 2) return null;
  const targetAmount=usedPctOrAmount(target);
  if(!targetAmount)return null;
  let previous=-1,previousStamp=-Infinity;
  for(const r of series){
    const stamp=Date.parse(r.observedAt),amount=usedPctOrAmount(r);
    if(!amount||!Number.isFinite(stamp)||stamp>now||stamp>=reset||stamp<=previousStamp||
      !Number.isFinite(amount.used)||!Number.isFinite(amount.max)||amount.max!==targetAmount.max||
      amount.used<0||amount.used>amount.max||amount.used<previous)return null;
    previous=amount.used;previousStamp=stamp;
  }
  if(series[series.length-1]?.id!==target.id)return null;
  const first = series[0]!;
  const last = series[series.length - 1]!;
  const elapsedHours = (Date.parse(last.observedAt) - Date.parse(first.observedAt)) / 3_600_000;
  if (!Number.isFinite(elapsedHours) || elapsedHours < 1 / 60) return null;

  const u1 = usedPctOrAmount(first);
  const u2 = usedPctOrAmount(last);
  if (!u1 || !u2 || u2.used < u1.used) return null;

  const rawVelocity=(u2.used-u1.used)/elapsedHours;
  const velocityPerHour=Math.round(rawVelocity*100)/100;
  if (velocityPerHour <= 0) {
    return { velocityPerHour: 0, unit: target.unit, sampleCount: series.length };
  }

  const remaining = Math.max(0, u2.max - u2.used);
  const hoursLeft = remaining / rawVelocity;
  const exhaustMs = Date.parse(last.observedAt) + hoursLeft * 3_600_000;
  const estimatedExhaustionAt =
    Number.isFinite(exhaustMs) && exhaustMs >= now && exhaustMs < reset && hoursLeft <= 24 * 60 ? new Date(exhaustMs).toISOString() : undefined;

  return {
    velocityPerHour,
    unit: target.unit,
    ...(estimatedExhaustionAt ? { estimatedExhaustionAt } : {}),
    sampleCount: series.length,
  };
}
