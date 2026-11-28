import { useLayoutEffect, useRef, useState } from "react";

export function useDetailSelection() {
  const [choice, setChoice] = useState<{ id: string | null; opener?: HTMLButtonElement }>();
  const headingRef = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    const heading = headingRef.current;
    if (!choice?.opener || !heading) return;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start", behavior: reduceMotion ? "instant" : "smooth" });
  }, [choice]);

  function setSelection(id: string | null | undefined, opener?: HTMLButtonElement) {
    setChoice(id === undefined ? undefined : { id, opener });
  }

  function close() {
    setSelection(null);
    if (choice?.opener?.isConnected) choice.opener.focus({ preventScroll: true });
  }

  return { selection: choice?.id, setSelection, headingRef, close };
}
