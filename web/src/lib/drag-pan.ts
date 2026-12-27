import { useEffect, type RefObject } from 'react';

/** How far the pointer must travel before a press counts as a drag and not a click. */
export const DRAG_THRESHOLD = 6;

/** Whether a press that moved this far is a drag (like scrolling on a phone) and not a click. */
export function isDrag(dx: number, dy: number, threshold = DRAG_THRESHOLD): boolean {
  return Math.hypot(dx, dy) >= threshold;
}

/**
 * Click-and-drag panning for a scrolling box, on top of its
 * normal scrolling. Mouse and pen only: touch keeps its native swipe. A press that moves less
 * than the threshold is left alone, so clicks on buttons and boxes work as before; once it is a
 * drag, the click that follows the release is swallowed.
 */
export function useDragPan(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    const found = ref.current;
    if (!found || !enabled) return;
    const el: HTMLElement = found;
    let start: { x: number; y: number; left: number; top: number; id: number } | null = null;
    let dragging = false;

    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      // Typing and pickers keep their own mouse behaviour.
      const target = e.target as HTMLElement;
      if (target.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
      // A press on the box's own scrollbar is the scrollbar's, not a pan.
      if (target === el && (e.offsetX > el.clientWidth || e.offsetY > el.clientHeight)) return;
      start = {
        x: e.clientX,
        y: e.clientY,
        left: el.scrollLeft,
        top: el.scrollTop,
        id: e.pointerId,
      };
      dragging = false;
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      // The button was let go somewhere we did not hear about.
      if (!(e.buttons & 1)) {
        up(e);
        return;
      }
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (!dragging) {
        if (!isDrag(dx, dy)) return;
        dragging = true;
        el.setPointerCapture(e.pointerId);
        el.dataset.panning = 'true';
      }
      el.scrollLeft = start.left - dx;
      el.scrollTop = start.top - dy;
      e.preventDefault();
    };
    function up(e: PointerEvent) {
      if (!start || e.pointerId !== start.id) return;
      if (dragging) {
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        // The click after a drag must not press whatever is under the pointer.
        const swallow = (c: Event) => c.stopPropagation();
        el.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener('click', swallow, true), 0);
      }
      delete el.dataset.panning;
      start = null;
      dragging = false;
    }

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  }, [ref, enabled]);
}
