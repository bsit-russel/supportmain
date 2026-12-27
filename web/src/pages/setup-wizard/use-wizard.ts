import type { WizardStepId, WizardStepState, WizardView } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export const WIZARD_KEY = ['setup-wizard'];

export function useWizard() {
  return useQuery({ queryKey: WIZARD_KEY, queryFn: () => api<WizardView>('/setup-wizard') });
}

/** Saves a wizard answer and puts the fresh view into the cache. */
export function useWizardMutation<T>(
  work: (input: T) => Promise<WizardView>,
  onDone?: (view: WizardView) => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: work,
    onSuccess: (view) => {
      queryClient.setQueryData(WIZARD_KEY, view);
      onDone?.(view);
    },
  });
}

export function useSetStep() {
  return useWizardMutation(({ step, state }: { step: WizardStepId; state: WizardStepState }) =>
    api<WizardView>(`/setup-wizard/steps/${step}`, {
      method: 'PUT',
      body: JSON.stringify({ state }),
    }),
  );
}
