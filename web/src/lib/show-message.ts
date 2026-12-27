/** Scrolls to the message and flashes it for a moment so it is easy to spot. */
export function showMessage(id: string): void {
  const el = document.getElementById(`message-${id}`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const flash = ['ring-2', 'ring-teal-500', 'bg-teal-500/10'];
  el.classList.add(...flash);
  window.setTimeout(() => el.classList.remove(...flash), 1800);
}
