import { useRef, useState } from "react";

type AnyFunction = (...args: never[]) => unknown;

/**
 * A function with one identity for the component's lifetime that always calls
 * the latest `fn`. A compiled child given it keeps its cached output when only
 * the callback's closure moved, which an inline handler from an uncompiled
 * parent (or one closing over a value that changes on every keystroke) would
 * otherwise defeat. `undefined` stays `undefined`, so optional handlers keep
 * meaning "not supported". Call it from handlers, never during render.
 */
export function useStableCallback<F extends AnyFunction>(fn: F): F;
export function useStableCallback<F extends AnyFunction>(
  fn: F | undefined,
): F | undefined;
export function useStableCallback<F extends AnyFunction>(
  fn: F | undefined,
): F | undefined {
  const latest = useRef(fn);
  // oxlint-disable-next-line ban-ref-current-assignment/ban-ref-current-assignment -- callback kept fresh behind a stable identity
  latest.current = fn;
  const [stable] = useState(
    () =>
      ((...args: Parameters<F>) =>
        (latest.current as F | undefined)?.(...args)) as unknown as F,
  );
  return fn ? stable : undefined;
}
