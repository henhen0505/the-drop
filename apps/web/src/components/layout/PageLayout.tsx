import { Suspense } from 'react';
import { Outlet } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { LoadingSpinner } from '../ui/LoadingSpinner';
import { Footer } from './Footer';
import { Header } from './Header';
import styles from './PageLayout.module.css';

/** react-router-dom v6 layout-route component -- rendered by a parent
 * `<Route element={<PageLayout />}>` with child routes rendering into
 * `<Outlet />`. */
export function PageLayout() {
  const { user } = useAuth();
  return (
    <>
      <Header />
      <main className={styles.main}>
        {/* Keyed by user: queryClient.clear() doesn't notify mounted observers, so a page left
            open across a logout or account switch is remounted instead of keeping the previous
            account's data and local state. Header and Footer persist. Lazy pages (the guides)
            show the spinner while their chunk loads. */}
        <Suspense fallback={<LoadingSpinner />}>
          <Outlet key={user?.id ?? 'anon'} />
        </Suspense>
      </main>
      <Footer />
    </>
  );
}
