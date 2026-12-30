import { model, Schema, type Types } from 'mongoose';

export const NOTIFICATION_CHANNELS = ['EMAIL', 'LOG'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** SUPPRESSED: not sent, because an earlier e-mail to the address bounced for good or was marked as spam. */
export const NOTIFICATION_STATUSES = ['QUEUED', 'SENT', 'FAILED', 'SUPPRESSED'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/**
 * What the mail provider (Amazon SES, through SNS) reported after SENT:
 * DELIVERED to the recipient's server, DELAYED (still retrying), SOFT_BOUNCED
 * (temporary), BOUNCED (permanent), COMPLAINED (marked as spam), REJECTED.
 */
export const DELIVERY_STATUSES = ['DELIVERED', 'DELAYED', 'SOFT_BOUNCED', 'BOUNCED', 'COMPLAINED', 'REJECTED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** An address with one of these is not mailed again. */
export const SUPPRESSING_DELIVERY: readonly DeliveryStatus[] = ['BOUNCED', 'COMPLAINED'];

export interface NotificationDelivery {
  status: DeliveryStatus | null;
  at: Date | null;
  /** The provider's reason (bounce type, diagnostic), when it gave one. */
  detail: string | null;
}

/** Links from a notification back to the records it was about; list filters use them. */
export interface NotificationRefs {
  cycleId: Types.ObjectId | null;
  acoId: Types.ObjectId | null;
  customerId: Types.ObjectId | null;
  invitationId: Types.ObjectId | null;
  userId: Types.ObjectId | null;
}

export interface NotificationDoc {
  _id: Types.ObjectId;
  channel: NotificationChannel;
  template: string;
  to: string;
  subject: string;
  body: string;
  html: string;
  vars: Record<string, unknown>;
  refs: NotificationRefs;
  status: NotificationStatus;
  error: string | null;
  sentAt: Date | null;
  /** The provider's id for the message (SES), to match its reports. */
  providerMessageId: string | null;
  /** Absent on rows written before delivery reports existed. */
  delivery?: NotificationDelivery;
  resendOf: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const refsSchema = new Schema<NotificationRefs>(
  {
    cycleId: { type: Schema.Types.ObjectId, default: null },
    acoId: { type: Schema.Types.ObjectId, default: null },
    customerId: { type: Schema.Types.ObjectId, default: null },
    invitationId: { type: Schema.Types.ObjectId, default: null },
    userId: { type: Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

const deliverySchema = new Schema<NotificationDelivery>(
  {
    status: { type: String, enum: [...DELIVERY_STATUSES, null], default: null },
    at: { type: Date, default: null },
    detail: { type: String, default: null },
  },
  { _id: false },
);

const schema = new Schema<NotificationDoc>(
  {
    channel: { type: String, enum: NOTIFICATION_CHANNELS, required: true },
    template: { type: String, required: true },
    to: { type: String, required: true },
    subject: { type: String, required: true },
    body: { type: String, required: true },
    html: { type: String, default: '' },
    vars: { type: Schema.Types.Mixed, default: () => ({}) },
    refs: { type: refsSchema, required: true, default: () => ({}) },
    status: { type: String, enum: NOTIFICATION_STATUSES, required: true, default: 'QUEUED' },
    error: { type: String, default: null },
    sentAt: { type: Date, default: null },
    providerMessageId: { type: String, default: null },
    delivery: { type: deliverySchema, required: true, default: () => ({ status: null, at: null, detail: null }) },
    resendOf: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, collection: 'notifications', minimize: false },
);

schema.index({ 'refs.cycleId': 1 });
schema.index({ 'refs.acoId': 1, createdAt: -1 });
schema.index({ status: 1 });
schema.index({ template: 1, createdAt: -1 });
// The suppression check before each e-mail, and matching provider reports.
schema.index({ to: 1, 'delivery.status': 1 });
schema.index({ providerMessageId: 1 }, { sparse: true });

export const NotificationModel = model<NotificationDoc>('Notification', schema);
