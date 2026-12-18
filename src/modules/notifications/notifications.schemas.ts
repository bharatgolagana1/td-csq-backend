import { z } from 'zod';

import { idSchema } from '../../core/ids.js';
import { listQuerySchema } from '../../core/pagination.js';

import { DELIVERY_STATUSES, NOTIFICATION_CHANNELS, NOTIFICATION_STATUSES } from './notifications.model.js';

export const notificationListQuery = listQuerySchema.extend({
  cycleId: idSchema.optional(),
  acoId: idSchema.optional(),
  userId: idSchema.optional(),
  template: z.string().trim().min(1).max(64).optional(),
  status: z.enum(NOTIFICATION_STATUSES).optional(),
  /** What the mail provider reported; `NONE` = nothing reported yet. */
  delivery: z.enum([...DELIVERY_STATUSES, 'NONE']).optional(),
});

export type NotificationListQuery = z.infer<typeof notificationListQuery>;

const refs = z.object({
  cycleId: z.string().nullable(),
  acoId: z.string().nullable(),
  customerId: z.string().nullable(),
  invitationId: z.string().nullable(),
  userId: z.string().nullable(),
});

export const notificationResponse = z.object({
  id: z.string(),
  channel: z.enum(NOTIFICATION_CHANNELS),
  template: z.string(),
  to: z.string(),
  subject: z.string(),
  body: z.string(),
  vars: z.record(z.string(), z.unknown()),
  refs,
  status: z.enum(NOTIFICATION_STATUSES),
  error: z.string().nullable(),
  sentAt: z.string().nullable(),
  /** What Amazon SES reported after sending (null status: nothing yet, or the LOG transport). */
  delivery: z.object({ status: z.enum(DELIVERY_STATUSES).nullable(), at: z.string().nullable(), detail: z.string().nullable() }),
  resendOf: z.string().nullable(),
  createdAt: z.string(),
});

export type NotificationDto = z.infer<typeof notificationResponse>;

// --- the in-app bell ---------------------------------------------------------

export const inboxItemResponse = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  /** A path in the web app, or null. */
  link: z.string().nullable(),
  read: z.boolean(),
  createdAt: z.string(),
});
export type InboxItemDto = z.infer<typeof inboxItemResponse>;

/** `GET /notifications/inbox`: the latest alerts, newest first, and how many are unread. */
export const inboxResponse = z.object({ items: z.array(inboxItemResponse), unread: z.number().int() });
export type InboxDto = z.infer<typeof inboxResponse>;

export const inboxItemParams = z.object({ id: idSchema });

export const sesEventsResponse = z.object({ outcome: z.enum(['confirmed', 'recorded', 'ignored']) });
