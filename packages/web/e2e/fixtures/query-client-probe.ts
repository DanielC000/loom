// Test-only read of the page's react-query MutationCache, used to prove a secret typed into a form does not
// linger there after a save (connections-ssh.spec.ts, mail-send.spec.ts). Moved here from connections-ssh.spec.ts
// so both specs share one probe.
import type { Page } from "./daemon";

/** Test-only access to the page's QueryClient, with NO hook shipped in the app: a minimal React DevTools
 *  global hook (installed before React loads) records each committed fiber root, and the probe walks the
 *  tree to the QueryClientProvider's `client` prop. Must run before the first navigation. */
export async function installQueryClientProbe(page: Page) {
  await page.addInitScript(() => {
    const roots = new Set<unknown>();
    (window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true, isDisabled: false, renderers: new Map(),
      inject: () => 1, checkDCE: () => {}, onScheduleFiberRoot: () => {}, onCommitFiberUnmount: () => {}, onPostCommitFiberRoot: () => {},
      onCommitFiberRoot: (_id: number, root: unknown) => { roots.add(root); },
    };
    (window as unknown as { __e2eFiberRoots: Set<unknown> }).__e2eFiberRoots = roots;
  });
}

/** Does any mutation in the page's MutationCache carry `needle` in its variables? Throws when the
 *  QueryClient can't be found, so a broken probe never reads as "absent". Also returns the cache size. */
export function mutationCacheCarries(page: Page, needle: string): Promise<{ carries: boolean; size: number }> {
  return page.evaluate((n) => {
    type Fiber = { child: Fiber | null; sibling: Fiber | null; memoizedProps?: { client?: { getMutationCache?: () => { getAll: () => { state: { variables?: unknown } }[] } } } };
    const roots = (window as unknown as { __e2eFiberRoots?: Set<{ current: Fiber }> }).__e2eFiberRoots;
    if (!roots || roots.size === 0) throw new Error("query-client probe: no React root recorded (install it before navigating)");
    for (const root of roots) {
      const stack: Fiber[] = [root.current];
      while (stack.length) {
        const f = stack.pop()!;
        const client = f.memoizedProps?.client;
        if (client && typeof client.getMutationCache === "function") {
          const all = client.getMutationCache().getAll();
          return { carries: all.some((m) => JSON.stringify(m.state.variables ?? null).includes(n)), size: all.length };
        }
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
      }
    }
    throw new Error("query-client probe: no QueryClientProvider found in the fiber tree");
  }, needle);
}
