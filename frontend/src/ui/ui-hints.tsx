import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const targetSelector = "[data-ui-hint]";
const showDelay = 400;
const hideDelay = 160;

export function UiHints() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  const host = anchor && (anchor.closest("dialog[open], :popover-open") ?? document.body);
  const description = anchor?.dataset.uiHint;

  useEffect(() => {
    let pending: HTMLElement | null = null;
    let timer: number | undefined;

    function schedule(target: HTMLElement | null, delay: number) {
      if (target === pending) return;
      window.clearTimeout(timer);
      pending = target;
      if (target) setAnchor(null);
      timer = window.setTimeout(() => setAnchor(target?.isConnected ? target : null), delay);
    }

    function onPointerHover(event: PointerEvent) {
      if (event.pointerType === "touch" || !(event.target instanceof HTMLElement || event.target instanceof SVGElement)) return;
      const label = event.target.closest("label");
      const hovered = event.target.closest<HTMLElement>(targetSelector) ??
        (label?.control?.matches(targetSelector) ? label.control : null);
      schedule(hovered, hovered ? showDelay : hideDelay);
    }

    function onPointerOut(event: PointerEvent) {
      if (event.pointerType === "touch" || event.relatedTarget instanceof Element) return;
      schedule(null, hideDelay);
    }

    function reset() {
      window.clearTimeout(timer);
      pending = null;
      setAnchor(null);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") reset();
    }

    document.addEventListener("pointerover", onPointerHover);
    document.addEventListener("pointermove", onPointerHover);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("pointerdown", reset, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", reset, true);
    window.addEventListener("resize", reset);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerover", onPointerHover);
      document.removeEventListener("pointermove", onPointerHover);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("pointerdown", reset, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", reset, true);
      window.removeEventListener("resize", reset);
    };
  }, []);

  useLayoutEffect(() => {
    const bubble = tip.current;
    if (!anchor || !bubble) return;
    const edge = 8;
    const gap = 5;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(edge, Math.min(rect.left, window.innerWidth - bubble.offsetWidth - edge));
    const below = rect.bottom + gap;
    const top = below + bubble.offsetHeight < window.innerHeight - edge ? below : rect.top - gap - bubble.offsetHeight;
    bubble.style.left = `${left}px`;
    bubble.style.top = `${Math.max(edge, top)}px`;
  }, [anchor, description]);

  return host && description && createPortal(<div ref={tip} className="ui-hint-tooltip" role="tooltip">{description}</div>, host);
}
