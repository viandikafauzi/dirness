/** A sleep that also resolves early (without throwing) when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** One-shot timeout with a cancel function. */
export function setOneShot(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

export type CancelTimer = () => void;

/** One-shot timer with a cancel function (could fire later, never repeats). */
export function scheduleTimer(callback: () => void, ms: number): CancelTimer {
  const timer = setTimeout(callback, Math.max(0, ms));
  return () => {
    clearTimeout(timer);
  };
}

/** Repeating timer with a stop function. */
export function startInterval(callback: () => void, ms: number): CancelTimer {
  const timer = setInterval(callback, Math.max(1, ms));
  return () => {
    clearInterval(timer);
  };
}
