import {
  scanArtistNewEvent,
  scanEventCancelled,
  scanEventRescheduled,
  scanEventTomorrow,
  scanPromoterApplicationRejections,
  scanRoleChanges,
  scanSubmissionUpdates,
} from '../../modules/notifications/notification-triggers';
import { logger } from '../../utils/logger';
import type { JobMessage } from '../poller';

export async function handleNotificationDispatch(_message: JobMessage): Promise<void> {
  const [
    eventTomorrow,
    eventCancelled,
    eventRescheduled,
    artistNewEvent,
    submissionUpdates,
    roleChanges,
    applicationRejections,
  ] = await Promise.all([
    scanEventTomorrow(),
    scanEventCancelled(),
    scanEventRescheduled(),
    scanArtistNewEvent(),
    scanSubmissionUpdates(),
    scanRoleChanges(),
    scanPromoterApplicationRejections(),
  ]);

  logger.info(
    {
      eventTomorrow,
      eventCancelled,
      eventRescheduled,
      artistNewEvent,
      submissionUpdates,
      roleChanges,
      applicationRejections,
    },
    'Notification dispatch job complete',
  );
}
