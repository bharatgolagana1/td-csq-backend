// The in-app bell (ARCHITECTURE §6 notifications): alerts for signed-in users.
// Most mirror an e-mail sent to a user (the templates below), so a user sees
// the same news in the app whether or not the e-mail arrived; others come from
// events with no e-mail (a cycle's results are ready).
import type { FilterQuery, Types } from 'mongoose';

import type { RequestContext } from '../../core/auth/session.js';
import { AppError } from '../../core/errors.js';
import { idString, toId } from '../../core/ids.js';

import { InboxItemModel, type InboxItemDoc } from './inbox.model.js';
import type { NotificationRefs } from './notifications.model.js';
import type { InboxDto, InboxItemDto } from './notifications.schemas.js';

/** E-mails to a signed-in user that also become an alert in the app; account set-up mails do not. */
export const INBOX_TEMPLATES: ReadonlySet<string> = new Set(['cycle-published', 'sampling-reminder', 'sampling-closed', 'sample-locked', 'sample-unlocked', 'generic']);

/** How many alerts the bell shows. */
export const INBOX_LIMIT = 30;

export interface NewInboxItem {
  userId: string | Types.ObjectId;
  orgId?: string | Types.ObjectId | null;
  kind: string;
  title: string;
  link?: string | null;
}

export async function addInboxItems(items: readonly NewInboxItem[]): Promise<number> {
  if (items.length === 0) return 0;
  const docs = await InboxItemModel.insertMany(
    items.map((item) => ({
      userId: toId(idString(item.userId)),
      orgId: item.orgId ? toId(idString(item.orgId)) : null,
      kind: item.kind,
      title: item.title,
      link: item.link ?? null,
      readAt: null,
    })),
  );
  return docs.length;
}

/** A link the API handed out (`${PUBLIC_WEB_URL}/registrations/…`) as a path in the web app, or null when it points elsewhere. */
function appPath(url: unknown, webUrl: string): string | null {
  if (typeof url !== 'string') return null;
  const root = webUrl.trim().replace(/\/+$/, '');
  if (!url.startsWith(`${root}/`)) return null;
  return url.slice(root.length);
}

/** Where an alert mirroring an e-mail takes the user. */
export function inboxLink(template: string, refs: NotificationRefs, vars: Record<string, unknown>, webUrl: string): string | null {
  switch (template) {
    case 'cycle-published':
    case 'sampling-reminder':
    case 'sampling-closed':
    case 'sample-locked':
    case 'sample-unlocked':
      return refs.cycleId ? `/sampling?cycleId=${idString(refs.cycleId)}` : '/sampling';
    case 'generic':
      return appPath(vars['linkUrl'], webUrl);
    default:
      return null;
  }
}

/** The user's alerts in the organisation they are acting for (and those for any organisation). */
function scopeFilter(ctx: RequestContext): FilterQuery<InboxItemDoc> {
  return { userId: toId(ctx.user.id), orgId: { $in: [toId(ctx.org.id), null] } };
}

function toItemDto(doc: InboxItemDoc): InboxItemDto {
  return {
    id: idString(doc._id),
    kind: doc.kind,
    title: doc.title,
    link: doc.link,
    read: doc.readAt !== null,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** `GET /inbox`: the latest alerts, newest first, and how many are unread. */
export async function listInbox(ctx: RequestContext): Promise<InboxDto> {
  const filter = scopeFilter(ctx);
  const [docs, unread] = await Promise.all([
    InboxItemModel.find(filter).sort({ createdAt: -1, _id: -1 }).limit(INBOX_LIMIT).lean<InboxItemDoc[]>(),
    InboxItemModel.countDocuments({ ...filter, readAt: null }),
  ]);
  return { items: docs.map(toItemDto), unread };
}

/** `POST /inbox/:id/read`; another user's alert is 404. */
export async function markInboxRead(ctx: RequestContext, id: string): Promise<InboxDto> {
  const result = await InboxItemModel.updateOne({ ...scopeFilter(ctx), _id: toId(id) }, [{ $set: { readAt: { $ifNull: ['$readAt', '$$NOW'] } } }]);
  if (result.matchedCount === 0) throw new AppError('NOT_FOUND', 'Alert not found');
  return listInbox(ctx);
}

/** `POST /inbox/read-all`. */
export async function markInboxAllRead(ctx: RequestContext): Promise<InboxDto> {
  await InboxItemModel.updateMany({ ...scopeFilter(ctx), readAt: null }, { $set: { readAt: new Date() } });
  return listInbox(ctx);
}
