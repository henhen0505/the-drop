import {
  scanArtistNewEvent,
  scanEventCancelled,
  scanEventRescheduled,
  scanEventTomorrow,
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
  ] = await Promise.all([
    scanEventTomorrow(),
    scanEventCancelled(),
    scanEventRescheduled(),
    scanArtistNewEvent(),
    scanSubmissionUpdates(),
    scanRoleChanges(),
  ]);

  logger.info(
    {
      eventTomorrow,
      eventCancelled,
      eventRescheduled,
      artistNewEvent,
      submissionUpdates,
      roleChanges,
    },
    'Notification dispatch job complete',
  );
}
