/**
 * The readable half of a data export: one self-contained web page. Everything in it comes
 * from stored data, some of it written by strangers, so every value is escaped; the page has
 * no scripts and loads nothing.
 */

export interface ExportSection {
  title: string;
  /** Column headings, then one row of values per record. */
  columns: string[];
  rows: unknown[][];
}

function escape(value: unknown): string {
  let text = '';
  if (value instanceof Date) text = value.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  else if (typeof value === 'object' && value !== null) text = JSON.stringify(value);
  else if (value !== null && value !== undefined) text = String(value);
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function exportPage(title: string, sections: ExportSection[]): string {
  const tables = sections.map(({ title: heading, columns, rows }) => {
    if (!rows.length) return `<h2>${escape(heading)}</h2><p>Nothing held.</p>`;
    const head = columns.map((c) => `<th>${escape(c)}</th>`).join('');
    const body = rows
      .map((row) => `<tr>${row.map((v) => `<td>${escape(v)}</td>`).join('')}</tr>`)
      .join('');
    return `<h2>${escape(heading)}</h2><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(title)}</title>
<style>
body { font: 14px/1.5 system-ui, sans-serif; margin: 2rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #bbb; padding: 4px 8px; text-align: left; vertical-align: top; }
td { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
</head>
<body>
<h1>${escape(title)}</h1>
${tables.join('\n')}
</body>
</html>
`;
}
