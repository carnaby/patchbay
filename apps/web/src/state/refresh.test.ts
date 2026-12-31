import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failureMessage, refreshData } from './refresh.ts';

const ok = { table: { columns: [], rows: [] } };
let qc: QueryClient;
let stops: (() => void)[] = [];

const watch = (queryKey: unknown[], queryFn: () => Promise<unknown>, enabled = true) => {
  stops.push(
    new QueryObserver(qc, { queryKey, queryFn, enabled, staleTime: Number.POSITIVE_INFINITY }).subscribe(
      () => {},
    ),
  );
};
const setup = () => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
};
const settled = () => vi.waitFor(() => expect(qc.isFetching()).toBe(0));

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  qc.clear();
});

describe('refreshData', () => {
  it('asks again for data that is still fresh, once per dataset however many widgets show it', async () => {
    setup();
    const load = vi.fn(async () => ok);
    watch(['data', 'd1', 'a', 'l', ''], load);
    watch(['data', 'd1', 'a', 'l', ''], load);
    await settled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(await refreshData(qc, 'd1')).toEqual({ total: 1, failed: 0 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('leaves alone other dashboards, other queries, views no longer shown and datasets waiting for a save', async () => {
    setup();
    const others = vi.fn(async () => ok);
    const waiting = vi.fn(async () => ok);
    watch(['data', 'd2', 'a', 'l', ''], others);
    watch(['preview', 'd1', 'a'], others);
    watch(['data', 'd1', 'b', 'l', ''], waiting, false);
    qc.setQueryData(['data', 'd1', 'a', 'l', 'old view'], ok);
    await settled();
    expect(await refreshData(qc, 'd1')).toEqual({ total: 0, failed: 0 });
    expect(others).toHaveBeenCalledTimes(2);
    expect(waiting).not.toHaveBeenCalled();
  });

  it('joins a request already on its way instead of sending a second one', async () => {
    setup();
    let finish = (_: unknown) => {};
    const load = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    qc.setQueryData(['data', 'd1', 'a', 'l', ''], ok);
    watch(['data', 'd1', 'a', 'l', ''], load);
    const poll = qc.refetchQueries({ queryKey: ['data', 'd1'] });
    const refresh = refreshData(qc, 'd1');
    finish(ok);
    await poll;
    expect(await refresh).toEqual({ total: 1, failed: 0 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('counts requests that failed and datasets the server could not load, and never throws', async () => {
    setup();
    let up = true;
    watch(['data', 'd1', 'a', 'l', ''], async () => {
      if (!up) throw new Error('offline');
      return ok;
    });
    watch(['data', 'd1', 'b', 'l', ''], async () => (up ? ok : { ...ok, error: 'The API answered 500' }));
    watch(['data', 'd1', 'c', 'l', ''], async () => ok);
    await settled();
    up = false;
    expect(await refreshData(qc, 'd1')).toEqual({ total: 3, failed: 2 });
  });
});

describe('failureMessage', () => {
  it('says nothing when all went well and names how much failed otherwise', () => {
    expect(failureMessage({ total: 3, failed: 0 })).toBeNull();
    expect(failureMessage({ total: 1, failed: 1 })).toBe('The data could not be refreshed.');
    expect(failureMessage({ total: 3, failed: 3 })).toBe('The data could not be refreshed.');
    expect(failureMessage({ total: 3, failed: 1 })).toBe('1 of 3 datasets could not be refreshed.');
  });
});
