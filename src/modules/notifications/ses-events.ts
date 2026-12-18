// Amazon SES delivery reports (ARCHITECTURE §6 notifications): SES publishes
// each e-mail's delivery, bounce, complaint, delay and rejection to an SNS
// topic, and SNS posts them to POST /public/ses-events. A message counts only
// when AWS signed it for the configured topic; each one updates the
// notifications row it names (message tag `notificationId`, else the SES
// message id). A later, weaker report never overwrites a stronger one.
import { verify } from 'node:crypto';

import { AppError } from '../../core/errors.js';
import { idString, isIdString, toId } from '../../core/ids.js';
import { logger } from '../../core/logger.js';

import { NotificationModel, type DeliveryStatus, type NotificationDoc } from './notifications.model.js';

export interface SesEventsConfig {
  /** `SES_EVENTS_TOPIC_ARN`; null turns the endpoint off (404). */
  topicArn: string | null;
  /** Fetches a URL's text (the signing certificate, the subscription confirmation); tests replace it. */
  fetchText?: (url: string) => Promise<string>;
}

let config: SesEventsConfig = { topicArn: null };
const certificates = new Map<string, string>();

export function configureSesEvents(next: SesEventsConfig): void {
  config = next;
  certificates.clear();
}

async function fetchText(url: string): Promise<string> {
  if (config.fetchText) return config.fetchText(url);
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`);
  return response.text();
}

/** SNS's own endpoints only: an https URL on sns.<region>.amazonaws.com. */
function isSnsUrl(value: unknown, pathPattern: RegExp): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname) && pathPattern.test(url.pathname);
  } catch {
    return false;
  }
}

type SnsMessage = Record<string, unknown>;

const SIGNED_FIELDS: Record<string, readonly string[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};

/** The text SNS signed: each signed field present, as `name\nvalue\n`, in its fixed order. */
export function snsStringToSign(message: SnsMessage): string {
  const fields = SIGNED_FIELDS[String(message['Type'])] ?? [];
  return fields
    .filter((field) => typeof message[field] === 'string')
    .map((field) => `${field}\n${String(message[field])}\n`)
    .join('');
}

async function assertSignedByAws(message: SnsMessage): Promise<void> {
  const certUrl = message['SigningCertURL'];
  const signature = message['Signature'];
  const version = message['SignatureVersion'];
  if (!isSnsUrl(certUrl, /\.pem$/) || typeof signature !== 'string' || (version !== '1' && version !== '2')) {
    throw new AppError('FORBIDDEN', 'Not a signed SNS message');
  }
  let certificate = certificates.get(certUrl);
  if (!certificate) {
    certificate = await fetchText(certUrl);
    certificates.set(certUrl, certificate);
  }
  const algorithm = version === '1' ? 'RSA-SHA1' : 'RSA-SHA256';
  let valid = false;
  try {
    valid = verify(algorithm, Buffer.from(snsStringToSign(message), 'utf8'), certificate, Buffer.from(signature, 'base64'));
  } catch {
    valid = false;
  }
  if (!valid) throw new AppError('FORBIDDEN', 'The SNS signature does not match');
}

/** Stronger reports win: a complaint after delivery stands, a late "delayed" never hides a bounce. */
const STRENGTH: Record<DeliveryStatus, number> = { DELAYED: 1, DELIVERED: 2, SOFT_BOUNCED: 2, REJECTED: 3, BOUNCED: 3, COMPLAINED: 4 };

export interface DeliveryReport {
  status: DeliveryStatus;
  at: Date;
  detail: string | null;
  notificationId: string | null;
  providerMessageId: string | null;
}

type SesEvent = Record<string, unknown> & { mail?: { messageId?: string; tags?: Record<string, string[]>; timestamp?: string } };

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const when = (value: unknown, fallback: Date): Date => {
  const date = typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : fallback;
};

/** What one SES event says about the e-mail, or null for events that change nothing (send, open, click). */
export function deliveryReportOf(event: SesEvent, now = new Date()): DeliveryReport | null {
  const type = text(event['eventType']) ?? text(event['notificationType']);
  const base = {
    notificationId: event.mail?.tags?.['notificationId']?.[0] ?? null,
    providerMessageId: text(event.mail?.messageId),
  };
  const section = (name: string) => (event[name] && typeof event[name] === 'object' ? (event[name] as Record<string, unknown>) : {});
  switch (type) {
    case 'Delivery': {
      const delivery = section('delivery');
      return { ...base, status: 'DELIVERED', at: when(delivery['timestamp'], now), detail: null };
    }
    case 'Bounce': {
      const bounce = section('bounce');
      const recipients = Array.isArray(bounce['bouncedRecipients']) ? (bounce['bouncedRecipients'] as Record<string, unknown>[]) : [];
      const diagnostic = text(recipients[0]?.['diagnosticCode']);
      const kind = [text(bounce['bounceType']), text(bounce['bounceSubType'])].filter(Boolean).join(' / ');
      return {
        ...base,
        status: bounce['bounceType'] === 'Permanent' ? 'BOUNCED' : 'SOFT_BOUNCED',
        at: when(bounce['timestamp'], now),
        detail: [kind, diagnostic].filter(Boolean).join(': ') || null,
      };
    }
    case 'Complaint': {
      const complaint = section('complaint');
      return { ...base, status: 'COMPLAINED', at: when(complaint['timestamp'], now), detail: text(complaint['complaintFeedbackType']) };
    }
    case 'DeliveryDelay': {
      const delay = section('deliveryDelay');
      return { ...base, status: 'DELAYED', at: when(delay['timestamp'], now), detail: text(delay['delayType']) };
    }
    case 'Reject': {
      const reject = section('reject');
      return { ...base, status: 'REJECTED', at: now, detail: text(reject['reason']) };
    }
    default:
      return null;
  }
}

/** Records a report on its notifications row; false when no row matches or a stronger report is already there. */
export async function recordDeliveryReport(report: DeliveryReport): Promise<boolean> {
  let doc: NotificationDoc | null = null;
  if (report.notificationId && isIdString(report.notificationId)) {
    doc = await NotificationModel.findById(toId(report.notificationId)).lean<NotificationDoc>();
  }
  if (!doc && report.providerMessageId) doc = await NotificationModel.findOne({ providerMessageId: report.providerMessageId }).lean<NotificationDoc>();
  if (!doc) return false;
  const current = doc.delivery?.status ?? null;
  if (current && STRENGTH[current] > STRENGTH[report.status]) return false;
  await NotificationModel.updateOne(
    { _id: doc._id },
    {
      $set: {
        delivery: { status: report.status, at: report.at, detail: report.detail },
        ...(doc.providerMessageId ? {} : { providerMessageId: report.providerMessageId }),
      },
    },
  );
  logger.info({ notificationId: idString(doc._id), status: report.status }, 'E-mail delivery report');
  return true;
}

export type SesEventsOutcome = 'confirmed' | 'recorded' | 'ignored';

/**
 * `POST /public/ses-events` with SNS's raw body: 404 while no topic is
 * configured, 400 when it is not JSON, 403 for another topic or a bad
 * signature. A subscription confirmation is confirmed; a notification records
 * its SES report.
 */
export async function handleSnsMessage(raw: unknown): Promise<{ outcome: SesEventsOutcome }> {
  if (!config.topicArn) throw new AppError('NOT_FOUND', 'SES delivery reports are not configured');
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new AppError('VALIDATION', 'The body is not an SNS message');
  }
  if (!parsed || typeof parsed !== 'object') throw new AppError('VALIDATION', 'The body is not an SNS message');
  const message = parsed as SnsMessage;
  if (message['TopicArn'] !== config.topicArn) throw new AppError('FORBIDDEN', 'Not the configured SNS topic');
  await assertSignedByAws(message);

  switch (message['Type']) {
    case 'SubscriptionConfirmation': {
      const subscribe = message['SubscribeURL'];
      if (!isSnsUrl(subscribe, /^\/?$/)) throw new AppError('FORBIDDEN', 'Unexpected subscription URL');
      await fetchText(subscribe);
      logger.info({ topicArn: config.topicArn }, 'Subscribed to SES delivery reports');
      return { outcome: 'confirmed' };
    }
    case 'Notification': {
      let event: SesEvent;
      try {
        event = JSON.parse(String(message['Message'])) as SesEvent;
      } catch {
        return { outcome: 'ignored' };
      }
      const report = deliveryReportOf(event);
      if (!report) return { outcome: 'ignored' };
      return { outcome: (await recordDeliveryReport(report)) ? 'recorded' : 'ignored' };
    }
    default:
      return { outcome: 'ignored' };
  }
}
