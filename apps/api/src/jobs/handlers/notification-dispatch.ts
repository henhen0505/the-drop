import {
  scanArtistNewEvent,
  scanEventCancelled,
  scanEventRescheduled,
  scanEventTomorrow,
  scanPromoterApplicationRejections,
  scanReportReviews,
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
    reportReviews,
  ] = await Promise.all([
    scanEventTomorrow(),
    scanEventCancelled(),
    scanEventRescheduled(),
    scanArtistNewEvent(),
    scanSubmissionUpdates(),
    scanRoleChanges(),
    scanPromoterApplicationRejections(),
    scanReportReviews(),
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
      reportReviews,
    },
    'Notification dispatch job complete',
  );
}
