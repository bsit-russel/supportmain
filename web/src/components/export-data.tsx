import { Download } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';

/**
 * Downloads everything held about one person as a ZIP (a page to read, a data file and their
 * files). A plain link, so the browser saves it itself.
 */
export function ExportData({ path }: { path: string }) {
  const [notes, setNotes] = useState(false);
  return (
    <div className="grid justify-items-start gap-2">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} />
        Include internal notes
      </label>
      <p className="text-xs text-muted-foreground">
        Check the file before you send it: it can name other people.
      </p>
      <Button asChild variant="outline">
        <a href={`/api/privacy/${path}/export?notes=${notes}`} download>
          <Download /> Export data
        </a>
      </Button>
    </div>
  );
}
