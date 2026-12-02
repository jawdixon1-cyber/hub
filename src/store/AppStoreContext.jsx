import { createContext, useContext, useRef, useEffect } from 'react';
import { useStore } from 'zustand';
import { createAppStore } from './appStore';

const AppStoreContext = createContext(null);

export function AppStoreProvider({ cloudData, orgId, children }) {
  const storeRef = useRef(null);
  const initializedRef = useRef(false);
  if (!storeRef.current) {
    storeRef.current = createAppStore(cloudData, orgId);
  }

  useEffect(() => { storeRef.current?.setOrgId?.(orgId); }, [orgId]);

  // When Supabase data arrives after initial cache-based load, hydrate the store
  useEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      return; // Skip first render (store already created with this cloudData)
    }
    if (cloudData && storeRef.current?.hydrateFromCloud) {
      // Speed check: when the Hub's data finished loading (ms since the page opened).
      if (typeof window !== 'undefined' && !window.__hubDataMs) window.__hubDataMs = Math.round(performance.now());
      storeRef.current.hydrateFromCloud(cloudData);
    }
  }, [cloudData]);

  return (
    <AppStoreContext.Provider value={storeRef.current}>
      {children}
    </AppStoreContext.Provider>
  );
}

export function useAppStore(selector) {
  const store = useContext(AppStoreContext);
  if (!store) throw new Error('useAppStore must be used within AppStoreProvider');
  return useStore(store, selector);
}

// Same as useAppStore, but returns undefined outside the provider (public, no-login pages).
const emptyStore = { getState: () => ({}), subscribe: () => () => {}, getInitialState: () => ({}) };
export function useAppStoreOptional(selector) {
  const store = useContext(AppStoreContext);
  return useStore(store || emptyStore, store ? selector : () => undefined);
}

// Access the raw store — exposes hydrateFromCloud for force-refreshing from Supabase
// without going through setters (which would write back).
export function useStoreHandle() {
  const store = useContext(AppStoreContext);
  if (!store) throw new Error('useStoreHandle must be used within AppStoreProvider');
  return store;
}
