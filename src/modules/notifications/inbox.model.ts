import { model, Schema, type Types } from 'mongoose';

/**
 * One alert in a signed-in user's bell: what happened (`title`), where to go
 * (`link`, a path in the web app), and whether it was read. `orgId` is the
 * organisation it concerns; null means any (a platform reviewer's alert).
 */
export interface InboxItemDoc {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  orgId: Types.ObjectId | null;
  /** The e-mail template it mirrors, or the event (`cycle-scored`). */
  kind: string;
  title: string;
  link: string | null;
  readAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<InboxItemDoc>(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    orgId: { type: Schema.Types.ObjectId, default: null },
    kind: { type: String, required: true },
    title: { type: String, required: true },
    link: { type: String, default: null },
    readAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'inbox' },
);

schema.index({ userId: 1, createdAt: -1 });
schema.index({ userId: 1, readAt: 1 });

export const InboxItemModel = model<InboxItemDoc>('InboxItem', schema);
