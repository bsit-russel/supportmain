import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';

/** A block of text to copy (a command, an address), with a Copy button. */
export function CodeBlock({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative rounded-md border bg-muted/40">
      <pre
        aria-label={label}
        className="overflow-x-auto whitespace-pre-wrap break-all p-2 pr-12 text-xs"
      >
        {text}
      </pre>
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-1 top-1 size-7"
        aria-label={copied ? 'Copied' : 'Copy'}
        title="Copy"
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}
