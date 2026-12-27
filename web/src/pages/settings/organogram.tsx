import { useQuery } from '@tanstack/react-query';
import { FormError } from '@/components/auth-layout';
import { useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { Organogram } from '@/pages/admin/teams';
import { treeData } from '@/pages/admin/tree-data';
import { useTree } from '@/pages/admin/shared';
import type { PersonView } from '@supportmain/shared';

/**
 * The organogram for every staff member: the same chart as Admin,
 * Departments and teams, but read-only, with names, titles and places only. Drag to pan.
 */
export function ReadOnlyOrganogram() {
  const access = useAccess();
  const tree = useTree();
  const people = useQuery({
    queryKey: ['organogram-people'],
    queryFn: () => api<PersonView[]>('/admin/organogram-people'),
  });
  if (tree.isPending || people.isPending || !access.data) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (tree.isError || people.isError) return <FormError error={tree.error ?? people.error} />;
  return (
    <section className="grid gap-2.5" aria-labelledby="settings-organogram">
      <h2 id="settings-organogram" className="text-lg font-medium">
        Organogram
      </h2>
      <Organogram data={treeData(tree.data, people.data)} access={access.data} readOnly />
    </section>
  );
}
