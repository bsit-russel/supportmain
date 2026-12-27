import { useQuery } from '@tanstack/react-query';
import { TimedConfirm } from '@/components/timed-confirm';
import { api } from '@/lib/api';

type Props = Omit<React.ComponentProps<typeof TimedConfirm>, 'askPassword' | 'microsoft'>;

/**
 * A timed confirmation for taking over or creating a super admin:
 * asks for the person's own password, or, when they have none because they only sign in
 * with Microsoft, for a fresh Microsoft sign-in.
 */
export function IdentityConfirm(props: Props) {
  const method = useQuery({
    queryKey: ['admin', 'confirm-method'],
    queryFn: () =>
      api<{ method: 'password' | 'microsoft'; fresh: boolean }>('/admin/confirm-method'),
    gcTime: 0,
    refetchInterval: (q) => (q.state.data?.method === 'microsoft' ? 3000 : false),
  });
  if (method.isPending) return null;
  return (
    <TimedConfirm
      {...props}
      askPassword
      microsoft={method.data?.method === 'microsoft' ? { fresh: method.data.fresh } : undefined}
    />
  );
}
