/**
 * The "by Byte Size IT" credit. Only on the sign-in screens and in the About dialog, never in
 * the everyday desk.
 */
export function Credit() {
  return (
    <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
      by
      <a
        href="https://byte-size.co.za"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Byte Size IT"
        className="rounded-sm opacity-90 transition-opacity hover:opacity-100"
      >
        {/* Teal on light backgrounds, cyan on dark ones. */}
        <img src="/byte-size-it-on-light.svg" alt="" className="h-6 w-auto dark:hidden" />
        <img src="/byte-size-it-on-dark.svg" alt="" className="hidden h-6 w-auto dark:block" />
      </a>
    </p>
  );
}
