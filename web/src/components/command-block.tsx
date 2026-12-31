import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';

/** A command to type on the server, set apart so it is clear where it starts and ends. */
export function CommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex w-0 min-w-full items-center gap-1 rounded-md border bg-muted p-1 pl-2">
      <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-foreground">
        <code>{command}</code>
      </pre>
      <Button
        type="button"
        variant="ghost"
        aria-label={copied ? 'Copied' : 'Copy command'}
        onClick={() => void navigator.clipboard?.writeText(command).then(() => setCopied(true))}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}
