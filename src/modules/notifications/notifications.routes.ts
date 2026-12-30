import { z } from 'zod';

import { route } from '../../core/http.js';
import { idSchema } from '../../core/ids.js';

import { listInbox, markInboxAllRead, markInboxRead } from './inbox.service.js';
import { inboxItemParams, inboxResponse, notificationListQuery, notificationResponse, sesEventsResponse } from './notifications.schemas.js';
import { listNotifications, resendNotification } from './notifications.service.js';
import { handleSnsMessage } from './ses-events.js';

export const notificationsRoutes = [
  // The signed-in user's bell: any session, only its own alerts. Declared before `/:id/…`.
  route({
    method: 'get',
    path: '/inbox',
    policy: { kind: 'session' },
    summary: 'The signed-in user’s latest alerts (newest first, at most 30) and the unread count',
    response: inboxResponse,
    handler: ({ ctx }) => listInbox(ctx),
  }),
  route({
    method: 'post',
    path: '/inbox/read-all',
    policy: { kind: 'session' },
    summary: 'Mark every alert read',
    response: inboxResponse,
    handler: ({ ctx }) => markInboxAllRead(ctx),
  }),
  route({
    method: 'post',
    path: '/inbox/:id/read',
    policy: { kind: 'session' },
    summary: 'Mark one alert read (404 for another user’s)',
    params: inboxItemParams,
    response: inboxResponse,
    handler: ({ ctx, params }) => markInboxRead(ctx, params.id),
  }),
  // Amazon SES delivery reports through SNS: the raw text body (app.ts), checked against AWS's signature.
  route({
    method: 'post',
    path: '/ses-events',
    policy: { kind: 'public' },
    summary: 'SNS delivery reports from Amazon SES (signed by AWS, for SES_EVENTS_TOPIC_ARN only); confirms the subscription, records delivered / bounced / complained',
    response: sesEventsResponse,
    handler: ({ req }) => handleSnsMessage(req.body),
  }),

  route({
    method: 'get',
    path: '/',
    policy: { kind: 'task', task: 'notifications.view' },
    summary: 'Notification log (filters cycleId, acoId, userId, template, status)',
    query: notificationListQuery,
    response: z.array(notificationResponse),
    handler: ({ ctx, query }) => listNotifications(ctx, query),
  }),
  route({
    method: 'post',
    path: '/:id/resend',
    policy: { kind: 'task', task: 'notifications.send' },
    params: z.object({ id: idSchema }),
    response: notificationResponse,
    status: 201,
    handler: ({ ctx, params }) => resendNotification(ctx, params.id),
  }),
];
