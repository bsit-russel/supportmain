import { useUnsavedGuard } from '@/lib/unsaved';
import type { AuthUser, HomeLayout, HomeModuleId, HomeWidget } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { PlusLabel } from '@/components/plus-label';
import { Button } from '@/components/ui/button';
import { Menu } from '@/components/ui/menu';
import { useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { clampSize, layoutFor, mergeForSave } from './blocks';
import { Greeting } from './greeting';
import { SetupBanner } from './setup-banner';
import { HomeGrid } from './grid';
import { HOME_MODULES, moduleById } from './modules';

const KEY = ['home-layout'];

/**
 * The home page: a greeting and the person's own dashboard.
 * The layout is saved on their profile and only changes in edit mode.
 */
export function HomePage({ user }: { user: AuthUser }) {
  const access = useAccess();
  const queryClient = useQueryClient();
  const saved = useQuery({
    queryKey: KEY,
    queryFn: () => api<HomeLayout>('/home-layout'),
    staleTime: Infinity,
  });
  const [draft, setDraft] = useState<HomeWidget[] | null>(null);
  const [resetting, setResetting] = useState(false);
  const editing = draft !== null;

  const available = (id: HomeModuleId) => moduleById(id).available(access.data);
  const savedWidgets = saved.data?.widgets ?? null;
  const fit = (list: HomeWidget[]) =>
    list.map((w) => ({ ...w, ...clampSize(w.w, w.h, moduleById(w.id)) }));
  const shown = draft ?? fit(layoutFor(savedWidgets, available));

  // Edit mode with something actually changed (opening it and closing it asks nothing).
  useUnsavedGuard(
    draft !== null &&
      (resetting ||
        JSON.stringify(draft) !== JSON.stringify(fit(layoutFor(savedWidgets, available)))),
  );
  const save = useMutation({
    mutationFn: (): Promise<HomeLayout> =>
      resetting
        ? api<HomeLayout>('/home-layout', { method: 'DELETE' })
        : api<HomeLayout>('/home-layout', {
            method: 'PUT',
            body: JSON.stringify({ widgets: mergeForSave(draft ?? [], savedWidgets, available) }),
          }),
    onSuccess: (layout) => {
      queryClient.setQueryData(KEY, layout);
      setDraft(null);
      setResetting(false);
    },
  });

  const change = (widgets: HomeWidget[]) => {
    setDraft(widgets);
    setResetting(false);
  };
  const addable = HOME_MODULES.filter(
    (m) => m.available(access.data) && !shown.some((w) => w.id === m.id),
  );
  const ready = !saved.isPending && !access.isPending;

  return (
    <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-2.5 p-2.5 sm:p-4">
      <SetupBanner />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Greeting displayName={user.displayName} />
        {ready && !saved.isError && !editing && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Edit layout"
            title="Edit layout"
            onClick={() => {
              setDraft(fit(layoutFor(savedWidgets, available)));
              setResetting(false);
            }}
          >
            <Pencil />
          </Button>
        )}
        {editing && (
          <div className="flex flex-wrap items-center gap-2">
            <Menu
              label="Add widget"
              trigger={({ toggle }) => (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={addable.length === 0}
                  onClick={toggle}
                >
                  <PlusLabel>widget</PlusLabel>
                </Button>
              )}
              items={addable.map((m) => ({
                label: m.title,
                icon: <m.icon className="size-4" />,
                onSelect: () => change([...shown, { id: m.id, w: m.w, h: m.h }]),
              }))}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDraft(fit(layoutFor(null, available)));
                setResetting(true);
              }}
            >
              <RotateCcw /> Reset to default
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(null);
                setResetting(false);
                save.reset();
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="save"
              disabled={save.isPending}
              onClick={() => save.mutate()}
            >
              Save layout
            </Button>
          </div>
        )}
      </div>
      <FormError error={save.error} />
      {ready && shown.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Nothing is on your Home page yet. Use the pencil to add widgets.
        </p>
      )}
      {ready && <HomeGrid widgets={shown} editing={editing} onChange={change} />}
    </div>
  );
}
