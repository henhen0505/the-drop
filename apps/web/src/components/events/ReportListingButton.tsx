import { useState } from 'react';
import { useAuth } from '../../hooks/useAuth';
import { ReportListingDialog } from './ReportListingDialog';
import styles from './ReportListingButton.module.css';

/** "Report listing" trigger. Signed-out users and admins (who edit listings directly) don't see it. */
export function ReportListingButton({ eventId }: { eventId: string }) {
  const { isAuthenticated, user } = useAuth();
  const [open, setOpen] = useState(false);

  if (!isAuthenticated || !user || user.role === 'ADMIN') return null;

  return (
    <>
      <button type="button" className={styles.button} onClick={() => setOpen(true)}>
        Report listing
      </button>
      {open && <ReportListingDialog eventId={eventId} onClose={() => setOpen(false)} />}
    </>
  );
}
