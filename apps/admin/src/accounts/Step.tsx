import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

// Takes focus when it opens, and hands it to `fallback` if it goes while holding it
export function Step({ title, fallback, children }: { title: string; fallback: RefObject<HTMLElement | null>; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const node = root.current!;
    const back = fallback.current;
    heading.current!.focus();
    return () => {
      if (node.contains(document.activeElement)) back?.focus();
    };
  }, [fallback]);
  return (
    <div ref={root}>
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      {children}
    </div>
  );
}
