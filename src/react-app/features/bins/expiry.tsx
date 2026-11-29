import { useSyncExternalStore } from "react";

/** 模块级共享分钟级时钟（每 30 秒刷新一次），避免列表中每个到期标签各自开启定时器。 */
const CLOCK_INTERVAL_MS = 30_000;
const clockListeners = new Set<() => void>();
let sharedNow = Date.now();
let clockTimer: number | null = null;

function subscribeClock(listener: () => void) {
  if (clockListeners.size === 0) {
    sharedNow = Date.now();
    clockTimer = window.setInterval(() => {
      sharedNow = Date.now();
      for (const notify of clockListeners) notify();
    }, CLOCK_INTERVAL_MS);
  }
  clockListeners.add(listener);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer !== null) {
      window.clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

function getClockSnapshot() {
  return sharedNow;
}

export function localDateTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function expiryFromInput(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function ExpiryLabel({ expiresAt }: { expiresAt: string | null }) {
  const now = useSyncExternalStore(
    expiresAt ? subscribeClock : () => () => {},
    getClockSnapshot,
  );
  if (!expiresAt) return <span>永不过期</span>;
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return <span>永不过期</span>;
  const minutes = Math.ceil((expiresMs - now) / 60000);
  const remaining = minutes > 1440 ? `${Math.ceil(minutes / 1440)} 天` : minutes > 60 ? `${Math.ceil(minutes / 60)} 小时` : `${minutes} 分钟`;
  const formatted = new Date(expiresMs).toLocaleString("zh-CN");
  return <span title={formatted}>{minutes <= 0 ? "已到期，请到回收站恢复" : `剩余 ${remaining} · 到期 ${formatted}`}</span>;
}
