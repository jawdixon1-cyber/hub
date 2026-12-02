import { lazy, Suspense } from 'react';

// Mail: work + personal Gmail in one inbox, with one shared tag list (each tag = the same Gmail label in both).
const EmailStep = lazy(() => import('../components/EmailStep'));

export default function Mail() {
  return (
    <div>
      <Suspense fallback={<p className="p-6 text-sm text-muted">Loading…</p>}>
        <EmailStep scope="all" />
      </Suspense>
    </div>
  );
}
