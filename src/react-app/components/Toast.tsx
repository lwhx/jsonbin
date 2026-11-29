import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

export type ToastKind = "success" | "error" | "info";
type Toast = { id: number; kind: ToastKind; message: string };
type ToastFn = (message: string, kind?: ToastKind) => void;

const ToastContext = createContext<ToastFn | null>(null);

const AUTO_DISMISS_MS = 3500;
const ERROR_DISMISS_MS = 6000;
const MAX_VISIBLE_TOASTS = 3;

/**
 * 全局瞬时通知提供器：用于跨页跳转或批量操作后的轻量反馈。
 * 卸载时统一清理全部自动关闭定时器，并在挤出旧通知时立即回收其定时器。
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const activeIds = useRef<number[]>([]);
  const nextId = useRef(0);

  useEffect(() => {
    return () => {
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
      activeIds.current = [];
    };
  }, []);

  const clearTimer = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const dismiss = useCallback((id: number) => {
    activeIds.current = activeIds.current.filter(item => item !== id);
    setToasts(list => list.filter(toast => toast.id !== id));
    clearTimer(id);
  }, [clearTimer]);

  const push = useCallback<ToastFn>((message, kind = "success") => {
    const id = ++nextId.current;
    // 超过可见上限时立即回收被挤出旧通知的定时器。
    while (activeIds.current.length >= MAX_VISIBLE_TOASTS) {
      const evicted = activeIds.current.shift();
      if (evicted !== undefined) clearTimer(evicted);
    }
    activeIds.current.push(id);
    setToasts(list => [...list.slice(-(MAX_VISIBLE_TOASTS - 1)), { id, kind, message }]);
    timers.current.set(id, setTimeout(() => dismiss(id), kind === "error" ? ERROR_DISMISS_MS : AUTO_DISMISS_MS));
  }, [clearTimer, dismiss]);

  return <ToastContext.Provider value={push}>
    {children}
    <div className="toast-stack" role="region" aria-label="通知">
      {toasts.map(toast => <div key={toast.id} className={`toast toast-${toast.kind}`}
        role={toast.kind === "error" ? "alert" : "status"}>
        <span>{toast.message}</span>
        <button type="button" className="toast-close" aria-label="关闭通知" onClick={() => dismiss(toast.id)}>×</button>
      </div>)}
    </div>
  </ToastContext.Provider>;
}

export function useToast() {
  const push = useContext(ToastContext);
  if (!push) throw new Error("useToast must be used inside ToastProvider");
  return push;
}
