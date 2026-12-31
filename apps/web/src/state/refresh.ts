/**
 * The dashboard's "Refresh data" action. It only asks the server again: how old an answer may be is the server's
 * decision (its caches keep the minimum interval of every source), so a click can never spend a public API's quota.
 */
import type { DatasetResult } from '@patchbay/core';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '../components/ui.tsx';

export interface RefreshOutcome {
  total: number;
  failed: number;
}

/**
 * Asks again for every dataset the page shows now, at its current filter values. Never rejects: a widget keeps its
 * last rows when a request fails, so the count is the only sign that they are old.
 */
export async function refreshData(qc: QueryClient, dashboardId: string): Promise<RefreshOutcome> {
  // Disabled ones wait for a save or a filter's choices, and are fetched on their own once those are there.
  const shown = qc
    .getQueryCache()
    .findAll({ queryKey: ['data', dashboardId], type: 'active' })
    .filter((q) => !q.isDisabled());
  const wanted = new Set(shown);
  // A poll already on its way answers this too.
  await qc.refetchQueries({ predicate: (q) => wanted.has(q) }, { cancelRefetch: false });
  const failed = shown.filter(
    (q) =>
      q.state.status === 'error' ||
      // Offline, the request waits for the connection.
      q.state.fetchStatus === 'paused' ||
      Boolean((q.state.data as DatasetResult | undefined)?.error),
  ).length;
  return { total: shown.length, failed };
}

export function failureMessage({ total, failed }: RefreshOutcome): string | null {
  if (failed === 0) return null;
  if (failed === total) return 'The data could not be refreshed.';
  return `${failed} of ${total} datasets could not be refreshed.`;
}

/** A cached answer comes back at once; the icon still turns long enough to be seen. */
const MIN_SPIN_MS = 500;
const DONE_MS = 1500;

export type RefreshState = 'idle' | 'running' | 'done';

export function useRefreshData(dashboardId: string): { state: RefreshState; refresh: () => void } {
  const qc = useQueryClient();
  const [state, setState] = useState<RefreshState>('idle');
  const running = useRef(false);

  useEffect(() => {
    if (state !== 'done') return;
    const timer = setTimeout(() => setState('idle'), DONE_MS);
    return () => clearTimeout(timer);
  }, [state]);

  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setState('running');
    const [outcome] = await Promise.all([
      refreshData(qc, dashboardId),
      new Promise((resolve) => setTimeout(resolve, MIN_SPIN_MS)),
    ]);
    running.current = false;
    const problem = failureMessage(outcome);
    if (problem) toast(problem, 'bad');
    setState(problem ? 'idle' : 'done');
  }, [qc, dashboardId]);

  return { state, refresh: () => void refresh() };
}
