import type { ReactNode } from 'react';
import { Credit } from '@/components/credit';
import { Logo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/** The centred card used by the sign-in and password pages. */
export function AuthLayout({ subtitle, children }: { subtitle: string; children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-4">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader className="justify-items-center">
          <Logo className="mb-2 size-12" title="" />
          <CardTitle>SupportMain</CardTitle>
          <CardDescription>{subtitle}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2.5">{children}</CardContent>
      </Card>
      <Credit />
    </div>
  );
}

export function FormError({ error }: { error: unknown }) {
  if (!error) return null;
  const message =
    error instanceof Error && error.name === 'ApiError'
      ? error.message
      : 'Something went wrong. Please try again.';
  return (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}
