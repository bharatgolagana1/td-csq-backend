// One link per customer and cycle: a customer sampled for both survey types
// gets one invitation e-mail, one link and one code for both surveys, and
// submits each on its own (optionally anonymously).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { idString, toId } from '../src/core/ids.js';
import { AssessmentModel } from '../src/modules/assessments/assessments.model.js';
import { CycleParticipantModel } from '../src/modules/cycles/cycle-participants.model.js';
import { InvitationModel, type InvitationDoc } from '../src/modules/invitations/invitations.model.js';
import { activateCycle, sendReminders, createPendingForSamples  } from '../src/modules/invitations/invitations.service.js';
import { otpIpLimiter } from '../src/modules/invitations/otp-limiter.js';
import { NotificationModel } from '../src/modules/notifications/notifications.model.js';

import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';
import { airportIdByIata, expectError, grantTasks } from './helpers/fixtures.js';
import { createTestCustomer, createTestCycle, createTestSurvey, DAY, formQuestionIds, otpFromMail, sampleOf, tokenFromMail } from './invitations.fixtures.js';

const PUBLIC = '/api/v1/public/assess';
const LINK_HEADER = 'x-csq-link-token';

let t: TestApp;
let admin: TestUser;
let superAdmin: TestUser;
let acoId: string;
let cycleId: string;
let customerId: string;
let token: string;
let session: string;

async function ofCustomer(): Promise<InvitationDoc[]> {
  return InvitationModel.find({ cycleId: toId(cycleId), customerId: toId(customerId) }).sort({ surveyType: 1 }).lean<InvitationDoc[]>();
}

const mails = (template: string) => NotificationModel.find({ template, 'refs.customerId': toId(customerId) }).sort({ createdAt: 1, _id: 1 }).lean();

/** Answers every question and remarks every section of one survey of the link, then submits it. */
async function complete(surveyType: 'DOMESTIC' | 'INTERNATIONAL', body: Record<string, unknown> = {}) {
  const at = (path: string) => `${PUBLIC}/${token}${path}?surveyType=${surveyType}`;
  const form = await t.anon.get(at('/form')).set(LINK_HEADER, session);
  expect(form.status, JSON.stringify(form.body)).toBe(200);
  expect(form.body.data.survey.code).toBe(surveyType);
  const answers = formQuestionIds(form.body.data).map((questionId) => ({ questionId, rating: 4 }));
  expect((await t.anon.patch(at('/answers')).set(LINK_HEADER, session).send({ answers })).status).toBe(200);
  const sectionRemarks = (form.body.data.categories as { id: string }[]).map((category) => ({ categoryId: category.id, remark: 'Fine' }));
  expect((await t.anon.patch(at('/remarks')).set(LINK_HEADER, session).send({ sectionRemarks })).status).toBe(200);
  return t.anon.post(at('/submit')).set(LINK_HEADER, session).send(body);
}

beforeAll(async () => {
  t = await createTestApp();
  superAdmin = await t.asUser({ orgType: 'ACFI', roleCode: 'SUPER_ADMIN' });
  admin = await t.asUser({ orgType: 'ACO', roleCode: 'ACO_ADMIN', orgCode: 'LINK-A', airportIata: 'DEL' });
  acoId = idString(admin.org._id);
  const domestic = await createTestSurvey('DOMESTIC');
  const international = await createTestSurvey('INTERNATIONAL');
  cycleId = await createTestCycle(
    {
      code: 'LINK-1',
      type: 'BOTH',
      minSampleSize: 1,
      status: 'ASSESSMENT_OPEN',
      samplingStart: new Date(Date.now() - 13 * DAY),
      samplingEnd: new Date(Date.now() - 3 * DAY),
      assessmentStart: new Date(Date.now() - 3 * DAY),
      assessmentEnd: new Date(Date.now() + 27 * DAY),
      surveyVersions: { DOMESTIC: domestic.id, INTERNATIONAL: international.id },
    },
    [admin.org],
  );
  customerId = await createTestCustomer({ acoId, airportId: await airportIdByIata('DEL'), name: 'Both Ways', contactPerson: 'Meera Nair', email: 'meera@both.test', type: 'FF' });
  await createPendingForSamples({ cycleId, acoId, samples: [sampleOf(customerId, 'DOMESTIC'), sampleOf(customerId, 'INTERNATIONAL')] });
  await CycleParticipantModel.updateOne({ cycleId, acoId }, { $set: { 'sampling.status': 'LOCKED', 'sampling.lockedAt': new Date() } });
});
afterAll(() => t.close());
beforeEach(() => otpIpLimiter.reset());

describe('one link for both surveys', () => {
  it('sends one invitation e-mail with one link for both surveys', async () => {
    expect(await activateCycle(cycleId)).toEqual({ sent: 2, skipped: 0 });
    const [domestic, international] = await ofCustomer();
    expect([domestic!.state, international!.state]).toEqual(['SENT', 'SENT']);
    expect(domestic!.tokenHash).toBe(international!.tokenHash);
    const invitations = await mails('assessment-invitation');
    expect(invitations).toHaveLength(1);
    expect(invitations[0]!.subject).toBe('Cycle LINK-1 · Domestic and International surveys: please rate LINK-A Cargo');
    token = await tokenFromMail(idString(domestic!._id));

    const status = await t.anon.get(`${PUBLIC}/${token}`);
    expect(status.body.data).toMatchObject({
      state: 'OPENED',
      surveyType: 'DOMESTIC',
      surveys: [
        { surveyType: 'DOMESTIC', state: 'OPENED', submittedAt: null },
        { surveyType: 'INTERNATIONAL', state: 'OPENED', submittedAt: null },
      ],
    });
  });

  it('one code verifies both surveys; each is answered and submitted on its own, the first anonymously', async () => {
    expect((await t.anon.post(`${PUBLIC}/${token}/otp`)).status).toBe(200);
    expect(await mails('assessment-otp')).toHaveLength(1);
    const otp = await otpFromMail(idString((await ofCustomer())[0]!._id));
    const verified = await t.anon.post(`${PUBLIC}/${token}/verify`).send({ otp });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    session = verified.body.data.sessionToken as string;
    expect((await ofCustomer()).map((doc) => doc.state)).toEqual(['VERIFIED', 'VERIFIED']);

    const first = await complete('DOMESTIC', { anonymous: true });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.state).toBe('SUBMITTED');
    const [domestic, international] = await ofCustomer();
    expect(domestic!.state).toBe('SUBMITTED');
    expect(international!.state).toBe('VERIFIED');
    expect((await AssessmentModel.findById(domestic!.assessmentId).lean())?.anonymous).toBe(true);
    expect((await t.anon.get(`${PUBLIC}/${token}`)).body.data).toMatchObject({ state: 'VERIFIED', surveyType: 'INTERNATIONAL' });

    const second = await complete('INTERNATIONAL');
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await AssessmentModel.findById(international!.assessmentId).lean())?.anonymous).toBe(false);
    const done = (await t.anon.get(`${PUBLIC}/${token}`)).body.data;
    expect(done.state).toBe('SUBMITTED');
    expect(done.surveys.map((survey: { state: string }) => survey.state)).toEqual(['SUBMITTED', 'SUBMITTED']);
    // A thank-you per survey.
    expect(await mails('assessment-thank-you')).toHaveLength(2);
    expectError(await t.anon.post(`${PUBLIC}/${token}/otp`), 412, 'PRECONDITION_FAILED');
  });

  it('a session covers only the link it was made for, and a survey the link does not hold is 404', async () => {
    const other = await createTestCustomer({ acoId, airportId: await airportIdByIata('DEL'), name: 'Domestic Only', contactPerson: 'Imran', email: 'imran@dom.test', type: 'CB', surveyType: 'DOMESTIC' });
    await createPendingForSamples({ cycleId, acoId, samples: [sampleOf(other, 'DOMESTIC')] });
    await activateCycle(cycleId);
    const single = (await InvitationModel.findOne({ cycleId: toId(cycleId), customerId: toId(other) }).lean<InvitationDoc>())!;
    const singleToken = await tokenFromMail(idString(single._id));
    const status = (await t.anon.get(`${PUBLIC}/${singleToken}`)).body.data;
    expect(status.surveys).toEqual([{ surveyType: 'DOMESTIC', state: 'OPENED', submittedAt: null }]);
    expectError(await t.anon.get(`${PUBLIC}/${singleToken}/form?surveyType=DOMESTIC`).set(LINK_HEADER, session), 404, 'NOT_FOUND');
    expectError(await t.anon.get(`${PUBLIC}/${singleToken}/form?surveyType=INTERNATIONAL`).set(LINK_HEADER, session), 404, 'NOT_FOUND');
  });
});

describe('reminders and resends of a shared link', () => {
  let reminded: string;

  beforeAll(async () => {
    // A second customer in both surveys, with nothing answered yet.
    reminded = await createTestCustomer({ acoId, airportId: await airportIdByIata('DEL'), name: 'Twice Freight', contactPerson: 'Asha', email: 'asha@twice.test', type: 'FF' });
    await createPendingForSamples({ cycleId, acoId, samples: [sampleOf(reminded, 'DOMESTIC'), sampleOf(reminded, 'INTERNATIONAL')] });
    await activateCycle(cycleId);
  });

  const docs = () => InvitationModel.find({ cycleId: toId(cycleId), customerId: toId(reminded) }).sort({ surveyType: 1 }).lean<InvitationDoc[]>();
  const sent = (template: string) => NotificationModel.find({ template, 'refs.customerId': toId(reminded) }).sort({ createdAt: 1, _id: 1 }).lean();

  it('one reminder e-mail for both surveys, with a new link that keeps the first one working', async () => {
    const before = await docs();
    const firstToken = await tokenFromMail(idString(before[0]!._id));
    const result = await sendReminders(cycleId, new Date(), { acoId });
    expect(result.sent).toBeGreaterThanOrEqual(2);
    const reminders = await sent('assessment-reminder');
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.subject).toMatch(/^Cycle LINK-1 · Domestic and International surveys: reminder to rate LINK-A Cargo by /);
    const after = await docs();
    expect(after.map((doc) => doc.remindersSent)).toEqual([1, 1]);
    expect(after[0]!.tokenHash).toBe(after[1]!.tokenHash);
    expect(after[0]!.tokenHash).not.toBe(before[0]!.tokenHash);
    const reminderToken = await tokenFromMail(idString(after[0]!._id), 'assessment-reminder');
    expect((await t.anon.get(`${PUBLIC}/${firstToken}`)).body.data.surveys).toHaveLength(2);
    expect((await t.anon.get(`${PUBLIC}/${reminderToken}`)).body.data.surveys).toHaveLength(2);
  });

  it('a resend from either survey sends one e-mail with a new link for both; the earlier links die', async () => {
    await grantTasks('ACO_ADMIN', ['cycles.view', 'notifications.send']);
    const [domestic] = await docs();
    const oldToken = await tokenFromMail(idString(domestic!._id), 'assessment-reminder');
    const invitationsBefore = (await sent('assessment-invitation')).length;
    const res = await superAdmin.post(`/api/v1/invitations/${idString(domestic!._id)}/resend`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await sent('assessment-invitation')).toHaveLength(invitationsBefore + 1);
    const after = await docs();
    expect(after.map((doc) => doc.state)).toEqual(['SENT', 'SENT']);
    expect(after[0]!.tokenHash).toBe(after[1]!.tokenHash);
    expect(after.every((doc) => doc.previousTokenHashes.length === 0)).toBe(true);
    expectError(await t.anon.get(`${PUBLIC}/${oldToken}`), 404, 'NOT_FOUND');
    const newToken = await tokenFromMail(idString(after[1]!._id));
    expect((await t.anon.get(`${PUBLIC}/${newToken}`)).body.data.surveys).toHaveLength(2);
  });
});
