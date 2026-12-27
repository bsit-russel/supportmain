import { useEffect, useState } from 'react';
import { firstName, greetingFor } from './blocks';

/**
 * A friendly hello on the Home page. It uses the browser's clock on purpose:
 * it is only a nicety, so unlike tickets it need not match the app's clock.
 */
export function Greeting({ displayName }: { displayName: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <h1 className="text-2xl font-semibold">
      {greetingFor(now)} {firstName(displayName)}!
    </h1>
  );
}
