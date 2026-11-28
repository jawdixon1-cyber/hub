import { createContext, useContext, useState, useEffect } from 'react';
import { supabase } from '../lib/supabase';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const [orgId, setOrgId] = useState(null);

  // Look up user's org_id from org_members when session changes
  useEffect(() => {
    if (!session?.user?.id) { setOrgId(null); return; }
    // Use this device's remembered org right away (the lookup can take 10+ s when the database is slow),
    // then confirm it in the background.
    const memKey = `hub-org-${session.user.id}`;
    let remembered = null;
    try { remembered = localStorage.getItem(memKey); } catch { /* private mode */ }
    if (remembered) setOrgId(remembered);
    supabase
      .from('org_members')
      .select('org_id')
      .eq('user_id', session.user.id)
      .limit(1)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) { if (!remembered) setOrgId(null); return; }
        const id = data?.org_id ?? null;
        setOrgId(id);
        try { if (id) localStorage.setItem(memKey, id); else localStorage.removeItem(memKey); } catch { /* full */ }
      })
      .catch(() => { if (!remembered) setOrgId(null); });
  }, [session?.user?.id]);

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (event === 'SIGNED_OUT' && !newSession) {
        // Don't immediately log out — try to recover the session first
        supabase.auth.getSession().then(({ data }) => {
          if (data?.session) {
            setSession(data.session);
          } else {
            setSession(null);
          }
        });
      } else {
        setSession(newSession);
      }
      setLoading(false);
    });

    // Also try to restore session on mount
    supabase.auth.getSession().then(({ data }) => {
      if (data?.session) setSession(data.session);
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  const signIn = (email, password) => {
    return supabase.auth.signInWithPassword({ email, password });
  };

  const signOut = () => {
    return supabase.auth.signOut();
  };

  const user = session?.user ?? null;
  const currentUser = user?.user_metadata?.display_name ?? null;
  // isOwner = the real role. ownerMode can be switched off with "Team view" so the
  // owner sees exactly what the crew sees (UI only; the server still knows he's the owner).
  const isOwner = user?.user_metadata?.role === 'owner';
  const [teamView, setTeamViewState] = useState(() => { try { return localStorage.getItem('hub-team-view') === '1'; } catch { return false; } });
  const setTeamView = (on) => { try { localStorage.setItem('hub-team-view', on ? '1' : '0'); } catch { /* ignore */ } setTeamViewState(on); };
  const ownerMode = isOwner && !teamView;

  return (
    <AuthContext.Provider value={{ session, user, currentUser, ownerMode, isOwner, teamView: isOwner && teamView, setTeamView, orgId, loading, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
