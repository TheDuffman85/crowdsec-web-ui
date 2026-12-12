import type { ReactNode } from 'react';

export function SummaryGrid({ children, compact = false }: { children: ReactNode; compact?: boolean }) {
  return (
    <div className={`grid gap-px overflow-hidden rounded-xl border border-gray-200 bg-gray-200 dark:border-gray-700 dark:bg-gray-700 ${compact
      ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-6'}`}>
      {children}
    </div>
  );
}

export function SummaryItem({ icon, label, value, detail, children }: {
  icon: ReactNode;
  label: string;
  value: string;
  detail?: string;
  children?: ReactNode;
}) {
  return (
    <div className="row-span-3 grid min-w-0 grid-rows-subgrid gap-1 bg-white p-3 wrap-anywhere sm:px-4 dark:bg-gray-800">
      <div className="flex items-start gap-2 text-xs font-medium text-gray-600 dark:text-gray-300 sm:text-sm">
        <span className="mt-0.5 hidden shrink-0 sm:block [&>svg]:size-4">{icon}</span>
        {label}
      </div>
      <p className="text-xl font-semibold tracking-tight text-gray-900 sm:text-2xl dark:text-white">{value}</p>
      <div className="text-xs text-gray-500 empty:hidden dark:text-gray-400">
        {detail && <p>{detail}</p>}
        {children}
      </div>
    </div>
  );
}
