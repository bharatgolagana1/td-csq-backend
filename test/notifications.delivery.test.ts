// Amazon SES delivery: the headers SES reads, SNS delivery reports (signed by
// AWS), the addresses no longer mailed after a bounce or complaint, and the
// in-app bell.
import { generateKeyPairSync, sign } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { idString, newId } from '../src/core/ids.js';
import type { CycleParticipantDoc } from '../src/modules/cycles/cycle-participants.model.js';
import type { CycleDoc } from '../src/modules/cycles/cycles.model.js';
import { alertResultsReady } from '../src/modules/cycles/cycles.notify.js';
import { InboxItemModel } from '../src/modules/notifications/inbox.model.js';
import { NotificationModel } from '../src/modules/notifications/notifications.model.js';
import { configureNotifications, isExampleAddress, send } from '../src/modules/notifications/notifications.service.js';
import { createSmtpTransport, sesHeaders, sesMessageId } from '../src/modules/notifications/notifications.transport.js';
import { configureSesEvents, snsStringToSign } from '../src/modules/notifications/ses-events.js';

import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';
import { expectError } from './helpers/fixtures.js';

const TOPIC = 'arn:aws:sns:ap-south-1:123456789012:csq-ses-events';
const CERT_URL = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-test.pem';
const EVENTS = '/api/v1/notifications/ses-events';
const WEB = 'http://localhost:5173';

let t: TestApp;
let operator: TestUser;
let reviewer: TestUser;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const fetched: string[] = [];

/** A message as SNS sends it, signed with the test key in place of AWS's. */
function signed(fields: Record<string, string>, version: '1' | '2' = '2'): Record<string, string> {
  const message = { TopicArn: TOPIC, MessageId: idString(newId()), Timestamp: new Date().toISOString(), SignatureVersion: version, SigningCertURL: CERT_URL, ...fields };
  const signature = sign(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256', Buffer.from(snsStringToSign(message), 'utf8'), privateKey).toString('base64');
  return { ...message, Signature: signature };
}

/** An SES event as SNS carries it (configuration-set event publishing). */
function sesEvent(type: string, notificationId: string | null, extra: Record<string, unknown> = {}, messageId = 'ses-message-1'): Record<string, string> {
  const mail = { messageId, timestamp: new Date().toISOString(), tags: notificationId ? { notificationId: [notificationId] } : {} };
  return signed({ Type: 'Notification', Message: JSON.stringify({ eventType: type, mail, ...extra }) });
}

const post = (body: unknown) => t.anon.post(EVENTS).set('Content-Type', 'text/plain; charset=UTF-8').send(typeof body === 'string' ? body : JSON.stringify(body));

/** An EMAIL-channel transport (the suppression check applies to e-mail only); returns its delivery mock. */
function emailTransport(deliver = vi.fn(async () => ({ providerMessageId: 'ses-message-1' }))): typeof deliver {
  configureNotifications({ transport: { channel: 'EMAIL', deliver }, from: 'no-reply@csq.test', webUrl: WEB, brandName: 'CSQ' });
  return deliver;
}

const generic = (to: string, refs: { userId?: string } = {}) =>
  send({ template: 'generic', to, vars: { subject: 'Hello', paragraphs: ['Hi'], linkUrl: `${WEB}/registrations/abc`, linkLabel: 'Open' }, refs });

beforeAll(async () => {
  t = await createTestApp();
  operator = await t.asUser({ orgType: 'ACO', roleCode: 'ACO_ADMIN', orgCode: 'MAIL-A', airportIata: 'DEL' });
  reviewer = await t.asUser({ orgType: 'ACFI', roleCode: 'SUPER_ADMIN' });
});
afterEach(() => {
  configureNotifications({ transport: { channel: 'LOG', deliver: async () => undefined }, from: 'no-reply@csq.test', webUrl: WEB, brandName: 'CSQ' });
  configureSesEvents({ topicArn: null });
});
afterAll(() => t.close());

describe('Amazon SES over SMTP', () => {
  it('names the configuration set and tags the notification, and reads the SES message id off the reply', async () => {
    expect(sesHeaders(undefined, 'n1')).toEqual({});
    expect(sesHeaders('csq', 'n1')).toEqual({ 'X-SES-CONFIGURATION-SET': 'csq', 'X-SES-MESSAGE-TAGS': 'notificationId=n1' });
    expect(sesMessageId('250 Ok 0109018c1a2b3c4d-abc-000000')).toBe('0109018c1a2b3c4d-abc-000000');
    expect(sesMessageId('250 2.0.0 OK queued')).toBeNull();

    const sendMail = vi.fn(async (_message: Record<string, unknown>) => ({ response: '250 Ok 0109-ses-id-000000' }));
    const transport = createSmtpTransport('smtp://localhost:2525', { configurationSet: 'csq' }, { sendMail });
    const receipt = await transport.deliver({ from: 'a@csq.test', to: 'b@x.test', subject: 'S', text: 'T', html: '<p>T</p>', notificationId: 'n42' });
    expect(receipt).toEqual({ providerMessageId: '0109-ses-id-000000' });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'b@x.test', headers: { 'X-SES-CONFIGURATION-SET': 'csq', 'X-SES-MESSAGE-TAGS': 'notificationId=n42' } }));
    expect(sendMail.mock.calls[0]?.[0]).not.toHaveProperty('notificationId');
  });

  it('keeps the provider message id on the row', async () => {
    emailTransport();
    const dto = await generic('kept@ops.csq.aero');
    expect(dto.status).toBe('SENT');
    expect((await NotificationModel.findById(dto.id).lean())?.providerMessageId).toBe('ses-message-1');
    expect(dto.delivery).toEqual({ status: null, at: null, detail: null });
  });

  it('never e-mails an example or reserved address, but still alerts the user in the app', async () => {
    for (const to of ['priya@mumbaiaircargo.example.in', 'a@example.in', 'b@EXAMPLE.com', 'c@x.test', 'd@host.invalid', 'e@box.localhost']) {
      expect(isExampleAddress(to), to).toBe(true);
    }
    for (const to of ['ops@csq.aero', 'a@gmail.com', 'b@example.info', 'c@myexample.in', 'd@testing.in']) {
      expect(isExampleAddress(to), to).toBe(false);
    }

    const deliver = emailTransport();
    const dto = await generic('Priya@MumbaiAirCargo.example.in', { userId: idString(operator.user._id) });
    expect(dto).toMatchObject({ status: 'SUPPRESSED', error: 'Not sent: an example address that cannot receive e-mail', sentAt: null });
    expect(deliver).not.toHaveBeenCalled();
    expect(await InboxItemModel.countDocuments({ userId: operator.user._id, title: 'Hello' })).toBe(1);
    await InboxItemModel.deleteMany({ userId: operator.user._id });
  });
});

describe('POST /notifications/ses-events (SNS)', () => {
  const configure = () => configureSesEvents({ topicArn: TOPIC, fetchText: async (url) => (fetched.push(url), url === CERT_URL ? publicPem : 'ok') });

  it('is off without a topic, and refuses another topic, a bad signature, a foreign certificate and a non-JSON body', async () => {
    expectError(await post(signed({ Type: 'Notification', Message: '{}' })), 404, 'NOT_FOUND');
    configure();
    expectError(await post('not json'), 400, 'VALIDATION');
    expectError(await post({ ...signed({ Type: 'Notification', Message: '{}' }), TopicArn: 'arn:aws:sns:ap-south-1:123456789012:other' }), 403, 'FORBIDDEN');
    expectError(await post({ ...signed({ Type: 'Notification', Message: '{}' }), Message: '{"tampered":true}' }), 403, 'FORBIDDEN');
    const foreign = signed({ Type: 'Notification', Message: '{}' });
    expectError(await post({ ...foreign, SigningCertURL: 'https://evil.example.com/cert.pem' }), 403, 'FORBIDDEN');
  });

  it('confirms the subscription by visiting SNS’s own URL only', async () => {
    configure();
    const subscribe = 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc';
    const res = await post(signed({ Type: 'SubscriptionConfirmation', Message: 'confirm', SubscribeURL: subscribe, Token: 'abc' }, '1'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ outcome: 'confirmed' });
    expect(fetched).toContain(subscribe);
    expectError(await post(signed({ Type: 'SubscriptionConfirmation', Message: 'confirm', SubscribeURL: 'https://evil.example.com/?x', Token: 'abc' })), 403, 'FORBIDDEN');
  });

  it('records delivered, then a complaint; a late delay never hides it; unknown rows and other events are ignored', async () => {
    emailTransport();
    const dto = await generic('deliver@ops.csq.aero');
    configure();
    expect((await post(sesEvent('Delivery', dto.id, { delivery: { timestamp: '2026-12-18T10:00:00.000Z' } }))).body.data).toEqual({ outcome: 'recorded' });
    let row = await NotificationModel.findById(dto.id).lean();
    expect(row?.delivery).toMatchObject({ status: 'DELIVERED', at: new Date('2026-12-18T10:00:00.000Z') });
    expect((await post(sesEvent('Complaint', dto.id, { complaint: { complaintFeedbackType: 'abuse' } }))).body.data.outcome).toBe('recorded');
    expect((await post(sesEvent('DeliveryDelay', dto.id, { deliveryDelay: { delayType: 'MailboxFull' } }))).body.data.outcome).toBe('ignored');
    row = await NotificationModel.findById(dto.id).lean();
    expect(row?.delivery).toMatchObject({ status: 'COMPLAINED', detail: 'abuse' });
    expect((await post(sesEvent('Open', dto.id))).body.data.outcome).toBe('ignored');
    expect((await post(sesEvent('Delivery', idString(newId()), {}, 'ses-unknown'))).body.data.outcome).toBe('ignored');
  });

  it('a permanent bounce is BOUNCED with its reason, matched by the SES message id when untagged; the address is then not mailed', async () => {
    const deliver = emailTransport(vi.fn(async () => ({ providerMessageId: 'ses-bounce-1' })));
    const dto = await generic('gone@ops.csq.aero');
    configure();
    const bounce = { bounce: { bounceType: 'Permanent', bounceSubType: 'NoEmail', bouncedRecipients: [{ emailAddress: 'gone@ops.csq.aero', diagnosticCode: 'smtp; 550 5.1.1 user unknown' }] } };
    const event = signed({ Type: 'Notification', Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'ses-bounce-1' }, ...bounce }) });
    expect((await post(event)).body.data.outcome).toBe('recorded');
    expect((await NotificationModel.findById(dto.id).lean())?.delivery).toMatchObject({ status: 'BOUNCED', detail: 'Permanent / NoEmail: smtp; 550 5.1.1 user unknown' });

    deliver.mockClear();
    const next = await generic('GONE@ops.csq.aero');
    expect(next).toMatchObject({ status: 'SUPPRESSED', error: 'Not sent: an earlier e-mail to this address bounced' });
    expect(deliver).not.toHaveBeenCalled();
    // A temporary bounce does not stop mail.
    const soft = await generic('busy@ops.csq.aero');
    const softEvent = signed({ Type: 'Notification', Message: JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'x', tags: { notificationId: [soft.id] } }, bounce: { bounceType: 'Transient' } }) });
    await post(softEvent);
    expect((await NotificationModel.findById(soft.id).lean())?.delivery?.status).toBe('SOFT_BOUNCED');
    expect((await generic('busy@ops.csq.aero')).status).toBe('SENT');
  });

  it('lists by delivery status on the Notifications page', async () => {
    const res = await reviewer.get('/api/v1/notifications?delivery=BOUNCED');
    expect(res.status).toBe(200);
    expect((res.body.data as { to: string; delivery: { status: string } }[]).map((row) => [row.to, row.delivery.status])).toEqual([['gone@ops.csq.aero', 'BOUNCED']]);
    expect((await reviewer.get('/api/v1/notifications?delivery=NONE')).status).toBe(200);
    expectError(await reviewer.get('/api/v1/notifications?delivery=LOST'), 400, 'VALIDATION');
  });
});

describe('the in-app bell', () => {
  it('an e-mail to a signed-in user also lands in their bell, with a link into the app; account set-up mail does not', async () => {
    await InboxItemModel.deleteMany({});
    await generic(reviewer.user.email, { userId: idString(reviewer.user._id) });
    await send({ template: 'account-invited', to: operator.user.email, vars: { name: 'A', orgName: 'B', roleName: 'C', loginUrl: WEB }, refs: { userId: idString(operator.user._id) } } as never);
    const inbox = await reviewer.get('/api/v1/notifications/inbox');
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
    expect(inbox.body.data).toMatchObject({ unread: 1, items: [{ kind: 'generic', title: 'Hello', link: '/registrations/abc', read: false }] });
    expect((await operator.get('/api/v1/notifications/inbox')).body.data).toEqual({ items: [], unread: 0 });
  });

  it('marks one read (another user’s is 404), then all', async () => {
    await generic(reviewer.user.email, { userId: idString(reviewer.user._id) });
    const before = (await reviewer.get('/api/v1/notifications/inbox')).body.data as { items: { id: string }[]; unread: number };
    expect(before.unread).toBe(2);
    const first = before.items[0]!.id;
    expectError(await operator.post(`/api/v1/notifications/inbox/${first}/read`), 404, 'NOT_FOUND');
    const one = await reviewer.post(`/api/v1/notifications/inbox/${first}/read`);
    expect(one.body.data.unread).toBe(1);
    expect((one.body.data.items as { id: string; read: boolean }[]).find((item) => item.id === first)?.read).toBe(true);
    const all = await reviewer.post('/api/v1/notifications/inbox/read-all');
    expect(all.body.data.unread).toBe(0);
    expectError(await t.anon.get('/api/v1/notifications/inbox'), 401, 'UNAUTHENTICATED');
  });

  it('a scored cycle tells everyone at each participating operator that its results are ready', async () => {
    const cycle = { _id: newId(), name: 'CSQ 2027 Q1' } as unknown as CycleDoc;
    const participant = { acoId: operator.org._id } as unknown as CycleParticipantDoc;
    expect(await alertResultsReady(cycle, [participant])).toBe(1);
    const inbox = (await operator.get('/api/v1/notifications/inbox')).body.data;
    expect(inbox).toMatchObject({ unread: 1, items: [{ kind: 'cycle-scored', title: 'Results for CSQ 2027 Q1 are ready', link: `/dashboard?cycleId=${idString(cycle._id)}` }] });
  });
});
