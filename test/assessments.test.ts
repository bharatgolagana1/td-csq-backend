import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppError } from '../src/core/errors.js';
import { clearEventHandlers, on, type Events } from '../src/core/events.js';
import { idString, newId, toId } from '../src/core/ids.js';
import { AssessmentModel } from '../src/modules/assessments/assessments.model.js';
import {
  getDraft,
  getForm,
  getOrCreateForInvitation,
  historySort,
  listSubmitted,
  patchAnswers,
  patchSectionRemarks,
  readiness,
  startSelf,
  submit,
} from '../src/modules/assessments/assessments.service.js';
import { AuditModel } from '../src/modules/audit/audit.model.js';
import { OrganisationModel } from '../src/modules/organisations/organisations.model.js';
import { SurveyModel } from '../src/modules/surveys/surveys.model.js';

import {
  createTestCustomer,
  createTestCycle,
  createTestSurvey,
  ctxOf,
  FOLLOW_UP_OPTIONS,
  remarkEverySection,
  setTestCycleStatus,
  type TestCycle,
  type TestSurvey,
} from './assessments.fixtures.js';
import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';
import { airportIdByIata, expectError, grantTasks, revokeTasks } from './helpers/fixtures.js';

const CUSTOMER_TASKS = ['assessments.scores', 'assessments.details'];

let t: TestApp;
let superAdmin: TestUser;
let adminA: TestUser;
let userA: TestUser;
let adminB: TestUser;
let del: string;
let bom: string;
let domestic: TestSurvey;
let international: TestSurvey;
let cycle: TestCycle;
let ffCustomerA: string;
let cbCustomerA: string;
let customerB: string;
const submitted: Events['assessment.submitted'][] = [];

function invitation(customerId: string, acoId: string, surveyType: 'DOMESTIC' | 'INTERNATIONAL' = 'DOMESTIC', cycleId = cycle.id) {
  return { _id: newId(), cycleId, acoId, customerId, surveyType };
}

beforeAll(async () => {
  t = await createTestApp();
  // This file asserts on the event itself; the real listeners are exercised by the flow test.
  clearEventHandlers();
  on('assessment.submitted', 'test.recordSubmitted', async (payload) => {
    submitted.push(payload);
  });
  superAdmin = await t.asUser({ orgType: 'ACFI', roleCode: 'SUPER_ADMIN' });
  adminA = await t.asUser({ orgType: 'ACO', roleCode: 'ACO_ADMIN', orgCode: 'ACO-A', airportIata: 'DEL', name: 'Asha Rao' });
  userA = await t.asUser({ orgType: 'ACO', roleCode: 'ACO_USER', orgCode: 'ACO-A', airportIata: 'DEL', name: 'Ravi Kumar' });
  adminB = await t.asUser({ orgType: 'ACO', roleCode: 'ACO_ADMIN', orgCode: 'ACO-B', airportIata: 'BOM' });
  del = await airportIdByIata('DEL');
  bom = await airportIdByIata('BOM');
  domestic = await createTestSurvey('DOMESTIC');
  international = await createTestSurvey('INTERNATIONAL');
  cycle = await createTestCycle({
    code: 'CSQ-2026-1',
    status: 'ASSESSMENT_OPEN',
    surveyVersions: { DOMESTIC: domestic.id, INTERNATIONAL: international.id },
    participants: [
      { org: adminA.org, surveyTypes: ['DOMESTIC', 'INTERNATIONAL'] },
      { org: adminB.org, surveyTypes: ['DOMESTIC'] },
    ],
  });
  const acoA = idString(adminA.org._id);
  ffCustomerA = await createTestCustomer({ acoId: acoA, airportId: del, name: 'Fast Forwarders', contactPerson: 'Meera Nair', email: 'meera@fastfwd.test', type: 'FF' });
  cbCustomerA = await createTestCustomer({ acoId: acoA, airportId: del, name: 'Clear Brokers', contactPerson: 'Imran Shaikh', email: 'imran@clearbrokers.test', type: 'CB' });
  customerB = await createTestCustomer({ acoId: idString(adminB.org._id), airportId: bom, name: 'Bombay Freight', contactPerson: 'Dev Patel', email: 'dev@bombayfreight.test', type: 'FF' });
});
afterAll(() => t.close());

describe('getOrCreateForInvitation', () => {
  it('creates one DRAFT assessment per invitation with the pinned survey version and the customer type, and returns it again afterwards', async () => {
    const inv = invitation(ffCustomerA, idString(adminA.org._id));
    const first = await getOrCreateForInvitation(inv);
    expect(first).toMatchObject({
      cycleId: cycle.id,
      acoId: idString(adminA.org._id),
      airportId: del,
      surveyId: domestic.id,
      surveyType: 'DOMESTIC',
      kind: 'CUSTOMER',
      customerType: 'FF',
      invitationId: idString(inv._id),
      userId: null,
      status: 'DRAFT',
      progress: { answered: 0, total: 4, pct: 0 },
      lastSavedAt: null,
      submittedAt: null,
    });
    const again = await getOrCreateForInvitation({ id: idString(inv._id), cycleId: inv.cycleId, acoId: inv.acoId, customerId: inv.customerId, surveyType: 'DOMESTIC' });
    expect(again.id).toBe(first.id);
    expect(await AssessmentModel.countDocuments({ invitationId: inv._id })).toBe(1);
  });

  it('pins the INTERNATIONAL version for an INTERNATIONAL invitation', async () => {
    const created = await getOrCreateForInvitation(invitation(cbCustomerA, idString(adminA.org._id), 'INTERNATIONAL'));
    expect(created).toMatchObject({ surveyId: international.id, surveyType: 'INTERNATIONAL', customerType: 'CB' });
  });

  it('refuses when the cycle pins no survey for the type, the operator is not a participant, or the customer or cycle is unknown', async () => {
    const noSurvey = await createTestCycle({
      code: 'DOM-ONLY',
      type: 'DOMESTIC',
      status: 'ASSESSMENT_OPEN',
      surveyVersions: { DOMESTIC: domestic.id, INTERNATIONAL: null },
      participants: [{ org: adminA.org, surveyTypes: ['DOMESTIC'] }],
    });
    await expect(getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id), 'INTERNATIONAL', noSurvey.id))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(getOrCreateForInvitation(invitation(customerB, idString(adminB.org._id), 'DOMESTIC', noSurvey.id))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(getOrCreateForInvitation(invitation(customerB, idString(adminA.org._id)))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id), 'DOMESTIC', idString(newId())))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('getForm', () => {
  it('renders the surveys form for the stakeholder type unchanged — survey, scale, questionCount, categories → questions / subcategories — plus the assessment and its progress', async () => {
    const ff = await getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id)));
    const form = await getForm(ff.id);
    expect(form.assessment.id).toBe(ff.id);
    expect(form.survey).toEqual({ id: domestic.id, code: 'DOMESTIC', name: 'DOMESTIC test survey', version: 1, status: 'PUBLISHED' });
    expect(form.stakeholderType).toBe('FF');
    expect(form.scale.map((step) => step.label)).toEqual(['Poor', 'Fair', 'Good', 'Very Good', 'Excellent']);
    expect(form.questionCount).toBe(4);
    expect(form.progress).toEqual({ answered: 0, total: 4, pct: 0 });
    expect(form.categories.map((category) => category.code)).toEqual(['INFRA', 'PROC']);
    const [infra, proc] = form.categories;
    expect(infra).toMatchObject({ id: domestic.section['INFRA'], code: 'INFRA', name: 'Infrastructure', order: 10, weightPct: 40 });
    expect(infra!.questions.map((question) => question.code)).toEqual(['Q.LOW']);
    expect(infra!.subcategories.map((sub) => sub.code)).toEqual(['STORAGE']);
    expect(infra!.subcategories[0]!.questions.map((question) => question.code)).toEqual(['Q.OPT', 'Q.REQ']);
    expect(infra!.subcategories[0]!.questions[0]).toEqual({
      id: domestic.q['Q.OPT'],
      categoryId: domestic.section['INFRA'],
      subcategoryId: domestic.section['STORAGE'],
      code: 'Q.OPT',
      text: 'Question Q.OPT',
      help: 'Rate the storage',
      order: 1,
      weightPct: null,
      mandatory: true,
      commentMode: 'OPTIONAL',
      followUp: null,
    });
    expect(infra!.questions[0]).toMatchObject({ subcategoryId: null, commentMode: 'REQUIRED_ON_LOW', followUp: { prompt: 'What went wrong?', options: FOLLOW_UP_OPTIONS } });
    // The inactive question and the CB-only question are not on an FF form.
    expect(proc!.questions.map((question) => question.code)).toEqual(['Q.PLAIN']);
    expect(proc!.subcategories).toEqual([]);
  });

  it('filters by stakeholder type: a customs broker gets the CB questions and not the FF-only one', async () => {
    const cb = await getOrCreateForInvitation(invitation(cbCustomerA, idString(adminA.org._id)));
    const form = await getForm(cb.id);
    const codes = form.categories.flatMap((category) => [...category.questions, ...category.subcategories.flatMap((sub) => sub.questions)]).map((q) => q.code);
    expect(codes).toEqual(['Q.OPT', 'Q.REQ', 'Q.NONE', 'Q.PLAIN']);
    expect(form.stakeholderType).toBe('CB');
    expect(form.questionCount).toBe(4);
    expect(form.progress.total).toBe(4);
    await expect(getForm(idString(newId()))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('patchAnswers', () => {
  let id: string;
  const issuesOf = async (answers: Parameters<typeof patchAnswers>[1]): Promise<string[]> => {
    try {
      await patchAnswers(id, answers);
    } catch (error) {
      if (error instanceof AppError && error.code === 'VALIDATION') {
        return (error.details as { issues: { path: string; message: string }[] }).issues.map((issue) => `${issue.path}: ${issue.message}`);
      }
      throw error;
    }
    return [];
  };

  beforeAll(async () => {
    id = (await getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id)))).id;
  });

  it('rejects a question that is not on the form, and the same question twice in one batch', async () => {
    expect(await issuesOf([{ questionId: domestic.q['Q.NONE']!, rating: 4 }])).toEqual([`answers.0.questionId: question ${domestic.q['Q.NONE']} is not on this form`]);
    expect(await issuesOf([{ questionId: domestic.q['Q.OFF']!, rating: 4 }])).toHaveLength(1);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 4 }, { questionId: domestic.q['Q.OPT']!, rating: 5 }])).toEqual([
      `answers.1.questionId: question ${domestic.q['Q.OPT']} appears twice in this batch`,
    ]);
  });

  it('requires exactly one of a rating or NA, and a rating between 1 and 5', async () => {
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']! }])).toEqual(['answers.0.rating: needs a rating from 1 to 5 or NA']);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: null, na: false }])).toHaveLength(1);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 4, na: true }])).toEqual(['answers.0.na: a rating and NA are exclusive']);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 6 }])).toContain('answers.0.rating: must be a whole number from 1 to 5');
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 2.5 }])).toHaveLength(1);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 4 }])).toEqual([]);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, na: true }])).toEqual([]);
  });

  it('allows missing, blank and non-empty comments regardless of legacy commentMode', async () => {
    for (const code of ['Q.REQ', 'Q.LOW']) {
      expect(await issuesOf([{ questionId: domestic.q[code]!, rating: 1 }])).toEqual([]);
      expect(await issuesOf([{ questionId: domestic.q[code]!, na: true, comment: '   ' }])).toEqual([]);
      expect(await issuesOf([{ questionId: domestic.q[code]!, rating: 5, comment: 'Spotless' }])).toEqual([]);
    }
    const cb = await getOrCreateForInvitation(invitation(cbCustomerA, idString(adminA.org._id)));
    expect((await patchAnswers(cb.id, [{ questionId: domestic.q['Q.NONE']!, rating: 4, comment: ' Nice ' }])).answered).toBe(1);
    expect((await getDraft(cb.id)).answers[0]?.comment).toBe('Nice');
    for (const comment of ['', '   ', null]) {
      await patchAnswers(cb.id, [{ questionId: domestic.q['Q.NONE']!, rating: 4, comment: 'Saved' }]);
      await patchAnswers(cb.id, [{ questionId: domestic.q['Q.NONE']!, rating: 4, comment }]);
      expect((await getDraft(cb.id)).answers[0]?.comment).toBeNull();
    }
  });

  it('allows follow-up options only on a Fair or Poor rating, only from the list, and only where the question offers them', async () => {
    const low = domestic.q['Q.LOW']!;
    expect(await issuesOf([{ questionId: low, rating: 4, followUp: ['Long delay'] }])).toEqual(['answers.0.followUp: follow-up options apply to a Fair or Poor rating only']);
    expect(await issuesOf([{ questionId: low, na: true, followUp: ['Long delay'] }])).toHaveLength(1);
    expect(await issuesOf([{ questionId: low, rating: 2, comment: 'Slow', followUp: ['Rude'] }])).toEqual(['answers.0.followUp.0: "Rude" is not one of the listed options']);
    expect(await issuesOf([{ questionId: low, rating: 2, comment: 'Slow', followUp: ['Long delay', 'Long delay'] }])).toEqual(['answers.0.followUp.1: "Long delay" is listed twice']);
    expect(await issuesOf([{ questionId: domestic.q['Q.OPT']!, rating: 1, followUp: ['Long delay'] }])).toEqual(['answers.0.followUp: this question has no follow-up options']);
    expect(await issuesOf([{ questionId: low, rating: 1, comment: 'Bad day', followUp: ['Long delay', 'Damaged cargo'] }])).toEqual([]);
    const draft = await getDraft(id);
    expect(draft.answers.find((answer) => answer.questionId === low)).toEqual({ questionId: low, rating: 1, na: false, comment: 'Bad day', followUp: ['Long delay', 'Damaged cargo'] });
  });

  it('merges by question, replaces an earlier answer for the same question, recounts and returns progress', async () => {
    const fresh = (await getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id)))).id;
    const one = await patchAnswers(fresh, [{ questionId: domestic.q['Q.OPT']!, rating: 3, comment: 'ok' }]);
    expect(one).toMatchObject({ answered: 1, total: 4, pct: 25 });
    expect(typeof one.lastSavedAt).toBe('string');
    const two = await patchAnswers(fresh, [{ questionId: domestic.q['Q.PLAIN']!, na: true }]);
    expect(two).toMatchObject({ answered: 2, total: 4, pct: 50 });
    const replaced = await patchAnswers(fresh, [{ questionId: domestic.q['Q.OPT']!, rating: 5 }]);
    expect(replaced).toMatchObject({ answered: 2, total: 4, pct: 50 });
    const draft = await getDraft(fresh);
    expect(draft.answers).toEqual([
      { questionId: domestic.q['Q.OPT'], rating: 5, na: false, comment: 'ok', followUp: [] },
      { questionId: domestic.q['Q.PLAIN'], rating: null, na: true, comment: null, followUp: [] },
    ]);
    expect(draft.progress).toEqual({ answered: 2, total: 4, pct: 50 });
    expect(draft.status).toBe('DRAFT');
    // A batch may be empty; nothing changes.
    expect((await patchAnswers(fresh, [])).answered).toBe(2);
    // A whole batch is refused when one entry is invalid.
    await expect(patchAnswers(fresh, [{ questionId: domestic.q['Q.REQ']!, rating: 4, comment: 'fine' }, { questionId: domestic.q['Q.LOW']!, rating: 6 }])).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await getDraft(fresh)).answers).toHaveLength(2);
  });
});

describe('patchSectionRemarks', () => {
  let id: string;
  const infra = () => domestic.section['INFRA']!;
  const proc = () => domestic.section['PROC']!;

  beforeAll(async () => {
    id = (await getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id)))).id;
  });

  it('saves one remark per section by merge, trims it, and an empty remark clears the section instead of storing it', async () => {
    expect((await getDraft(id)).sectionRemarks).toEqual([]);
    const saved = await patchSectionRemarks(id, [{ categoryId: infra(), remark: '  Sheds are tight in the peak  ' }]);
    expect(saved.sectionRemarks).toEqual([{ categoryId: infra(), remark: 'Sheds are tight in the peak' }]);
    expect(typeof saved.lastSavedAt).toBe('string');
    // A batch names only the sections it changes; the others stay.
    await patchSectionRemarks(id, [{ categoryId: proc(), remark: 'Smooth paperwork' }]);
    await patchSectionRemarks(id, [{ categoryId: infra(), remark: 'Better after the new shed' }]);
    expect((await getDraft(id)).sectionRemarks).toEqual([
      { categoryId: infra(), remark: 'Better after the new shed' },
      { categoryId: proc(), remark: 'Smooth paperwork' },
    ]);
    const cleared = await patchSectionRemarks(id, [{ categoryId: infra(), remark: '   ' }]);
    expect(cleared.sectionRemarks).toEqual([{ categoryId: proc(), remark: 'Smooth paperwork' }]);
    expect((await AssessmentModel.findById(id).lean())!.sectionRemarks).toEqual([{ categoryId: proc(), remark: 'Smooth paperwork' }]);
    // Remarks leave the answers and their progress alone.
    const draft = await getDraft(id);
    expect(draft.answers).toEqual([]);
    expect(draft.progress).toEqual({ answered: 0, total: 4, pct: 0 });
    expect((await readiness(id)).missingSectionRemarks).toEqual([infra()]);
  });

  it('refuses the whole batch for a category not on the form (a subcategory is not a section) or named twice', async () => {
    await expect(patchSectionRemarks(id, [{ categoryId: idString(newId()), remark: 'Elsewhere' }])).rejects.toMatchObject({
      code: 'VALIDATION',
      details: { issues: [{ path: 'sectionRemarks.0.categoryId' }] },
    });
    await expect(patchSectionRemarks(id, [{ categoryId: domestic.section['STORAGE']!, remark: 'Storage' }])).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(patchSectionRemarks(id, [{ categoryId: infra(), remark: 'One' }, { categoryId: infra(), remark: 'Two' }])).rejects.toMatchObject({
      code: 'VALIDATION',
      details: { issues: [{ path: 'sectionRemarks.1.categoryId', message: `category ${infra()} appears twice in this batch` }] },
    });
    expect((await getDraft(id)).sectionRemarks).toEqual([{ categoryId: proc(), remark: 'Smooth paperwork' }]);
    await expect(patchSectionRemarks(idString(newId()), [])).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reads an assessment stored before remarks existed as having none', async () => {
    await AssessmentModel.collection.updateOne({ _id: toId(id) }, { $unset: { sectionRemarks: '' } });
    expect((await getDraft(id)).sectionRemarks).toEqual([]);
    expect((await readiness(id)).missingSectionRemarks).toEqual([infra(), proc()]);
    expect((await patchSectionRemarks(id, [{ categoryId: proc(), remark: 'Back again' }])).sectionRemarks).toEqual([{ categoryId: proc(), remark: 'Back again' }]);
  });
});

describe('readiness and submit', () => {
  let id: string;
  const acoA = () => idString(adminA.org._id);

  beforeAll(async () => {
    id = (await getOrCreateForInvitation(invitation(ffCustomerA, acoA()))).id;
  });

  it('lists the unanswered questions and the sections without a remark in form order, and refuses to submit until none are left', async () => {
    const sections = [domestic.section['INFRA'], domestic.section['PROC']];
    expect(await readiness(id)).toEqual({
      answered: 0,
      total: 4,
      missing: [domestic.q['Q.LOW'], domestic.q['Q.OPT'], domestic.q['Q.REQ'], domestic.q['Q.PLAIN']],
      missingSectionRemarks: sections,
      complete: false,
    });
    await patchAnswers(id, [
      { questionId: domestic.q['Q.REQ']!, rating: 4, comment: 'Good' },
      { questionId: domestic.q['Q.PLAIN']!, rating: 5 },
    ]);
    expect(await readiness(id)).toEqual({ answered: 2, total: 4, missing: [domestic.q['Q.LOW'], domestic.q['Q.OPT']], missingSectionRemarks: sections, complete: false });
    const link = { audience: 'participant' as const, subject: 'inv', claims: { asg: id }, expiresAt: new Date(Date.now() + 60_000) };
    const refused = await submit(link, id).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED', details: { missing: [domestic.q['Q.LOW'], domestic.q['Q.OPT']], missingSectionRemarks: sections } });
    expect(submitted).toHaveLength(0);
  });

  it('a link session for another assessment, a registration link, or a signed-in user of another operator gets 404', async () => {
    const other = { audience: 'participant' as const, subject: 'inv', claims: { asg: idString(newId()) }, expiresAt: new Date(Date.now() + 60_000) };
    await expect(submit(other, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const registration = { audience: 'registration' as const, subject: 'reg', claims: {}, expiresAt: new Date(Date.now() + 60_000) };
    await expect(submit(registration, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(submit(ctxOf(adminB), id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('every question answered is not enough: submit waits for a remark on every section', async () => {
    await patchAnswers(id, [
      { questionId: domestic.q['Q.OPT']!, na: true },
      { questionId: domestic.q['Q.LOW']!, rating: 2, comment: 'Slow gate', followUp: ['Long delay'] },
    ]);
    const infra = domestic.section['INFRA']!;
    const proc = domestic.section['PROC']!;
    expect(await readiness(id)).toEqual({ answered: 4, total: 4, missing: [], missingSectionRemarks: [infra, proc], complete: false });
    const link = { audience: 'participant' as const, subject: 'inv', claims: { asg: id }, expiresAt: new Date(Date.now() + 60_000) };
    await expect(submit(link, id)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Add a remark to every section before submitting (2 left)',
      details: { missing: [], missingSectionRemarks: [infra, proc] },
    });
    await patchSectionRemarks(id, [{ categoryId: infra, remark: 'Gate queues in the evening' }]);
    expect(await readiness(id)).toMatchObject({ missingSectionRemarks: [proc], complete: false });
    await expect(submit(link, id)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', details: { missingSectionRemarks: [proc] } });
    await patchSectionRemarks(id, [{ categoryId: proc, remark: 'Paperwork is quick' }]);
    expect(await readiness(id)).toEqual({ answered: 4, total: 4, missing: [], missingSectionRemarks: [], complete: true });
    expect(submitted).toHaveLength(0);
  });

  it('submits once complete: SUBMITTED + submittedAt, the event with kind / surveyType / invitationId, the audit row; then everything is read-only', async () => {
    expect((await readiness(id)).complete).toBe(true);
    const link = { audience: 'participant' as const, subject: 'inv', claims: { asg: id, aco: acoA() }, expiresAt: new Date(Date.now() + 60_000) };
    const result = await submit(link, id, { anonymous: true });
    expect(result.status).toBe('SUBMITTED');
    expect(result.submittedAt).toBeTruthy();
    expect(result.progress).toEqual({ answered: 4, total: 4, pct: 100 });

    const doc = await AssessmentModel.findById(id).lean();
    expect(doc!.anonymous).toBe(true);
    expect(submitted).toEqual([
      { assessmentId: id, cycleId: cycle.id, acoId: acoA(), kind: 'CUSTOMER', surveyType: 'DOMESTIC', answerMode: 'SINGLE', invitationId: idString(doc!.invitationId!) },
    ]);
    const audit = await AuditModel.findOne({ action: 'assessment.submitted', entityId: id }).lean();
    expect(audit).toMatchObject({ entity: 'assessment', actorUserId: null });
    expect(idString(audit!.orgId!)).toBe(acoA());
    expect(audit!.after).toMatchObject({ kind: 'CUSTOMER', surveyType: 'DOMESTIC', answeredCount: 4, questionCount: 4, anonymous: true });
    // The later history checks expect a named customer.
    await AssessmentModel.updateOne({ _id: toId(id) }, { $set: { anonymous: false } });

    await expect(submit(link, id)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(patchAnswers(id, [{ questionId: domestic.q['Q.OPT']!, rating: 1 }])).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(patchSectionRemarks(id, [{ categoryId: domestic.section['PROC']!, remark: 'Changed my mind' }])).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const draft = await getDraft(id);
    expect(draft.status).toBe('SUBMITTED');
    expect(draft.sectionRemarks).toEqual([
      { categoryId: domestic.section['INFRA'], remark: 'Gate queues in the evening' },
      { categoryId: domestic.section['PROC'], remark: 'Paperwork is quick' },
    ]);
    expect(submitted).toHaveLength(1);
  });

  it('a failing listener rolls the submit back', async () => {
    const other = (await getOrCreateForInvitation(invitation(cbCustomerA, acoA()))).id;
    await patchAnswers(other, [
      { questionId: domestic.q['Q.OPT']!, rating: 4 },
      { questionId: domestic.q['Q.REQ']!, rating: 4, comment: 'fine' },
      { questionId: domestic.q['Q.NONE']!, rating: 3 },
      { questionId: domestic.q['Q.PLAIN']!, rating: 3 },
    ]);
    await remarkEverySection(other);
    on('assessment.submitted', 'test.failing', async () => {
      throw new Error('listener down');
    });
    const link = { audience: 'participant' as const, subject: 'inv', claims: { asg: other }, expiresAt: new Date(Date.now() + 60_000) };
    try {
      await expect(submit(link, other)).rejects.toThrow('listener down');
    } finally {
      clearEventHandlers();
      on('assessment.submitted', 'test.recordSubmitted', async (payload) => {
        submitted.push(payload);
      });
    }
    expect((await getDraft(other)).status).toBe('DRAFT');
  });

  it('listSubmitted returns SUBMITTED assessments of the operator in the cycle, optionally by kind, in the engine shape', async () => {
    const rows = await listSubmitted(cycle.id, acoA());
    expect(rows.map((row) => row.id)).toEqual([id]);
    expect(rows[0]).toMatchObject({ kind: 'CUSTOMER', customerType: 'FF', surveyType: 'DOMESTIC', customerId: ffCustomerA });
    expect(rows[0]!.answers).toHaveLength(4);
    expect(rows[0]!.answers.find((answer) => answer.questionId === domestic.q['Q.LOW'])).toMatchObject({ rating: 2, na: false, followUp: ['Long delay'] });
    expect(await listSubmitted(cycle.id, acoA(), 'SELF')).toEqual([]);
    expect(await listSubmitted(cycle.id, idString(adminB.org._id))).toEqual([]);
  });
});

describe('self assessment', () => {
  const path = '/api/v1/assessments/self/DOMESTIC';
  let selfId: string;

  it('opens nothing until started; starting makes one draft on the latest published survey with every active question, whatever the cycles are doing', async () => {
    // No cycle needs to be open: the self-assessment is not tied to one.
    await setTestCycleStatus(cycle.id, 'SCORED');
    try {
      const before = await userA.get(path);
      expect(before.status).toBe(200);
      expect(before.body.data).toEqual({ surveyType: 'DOMESTIC', answerMode: 'SINGLE', draft: null, lastSubmitted: null });
      expect(await AssessmentModel.countDocuments({ kind: 'SELF', acoId: userA.org._id })).toBe(0);

      const res = await userA.post(path);
      expect(res.status).toBe(200);
      selfId = res.body.data.assessment.id;
      expect(res.body.data.assessment).toMatchObject({
        kind: 'SELF',
        cycleId: null,
        surveyType: 'DOMESTIC',
        surveyId: domestic.id,
        answerMode: 'SINGLE',
        acoId: idString(userA.org._id),
        customerType: null,
        invitationId: null,
        userId: idString(userA.user._id),
        status: 'DRAFT',
        progress: { answered: 0, total: 5, pct: 0 },
        lastSavedAt: null,
      });
      expect(res.body.data).toMatchObject({ stakeholderType: null, questionCount: 5, answers: [], sectionRemarks: [], progress: { answered: 0, total: 5, pct: 0 } });
      const codes = (res.body.data.categories as { questions: { code: string }[]; subcategories: { questions: { code: string }[] }[] }[]).flatMap((c) => [
        ...c.questions.map((q) => q.code),
        ...c.subcategories.flatMap((sub) => sub.questions.map((q) => q.code)),
      ]);
      expect(codes).toEqual(['Q.LOW', 'Q.OPT', 'Q.REQ', 'Q.NONE', 'Q.PLAIN']);

      // Starting again, or reading, finds the same draft: one in progress per survey type.
      expect((await adminA.post(path)).body.data.assessment.id).toBe(selfId);
      expect((await adminA.get(path)).body.data.draft.assessment.id).toBe(selfId);
      const twice = await Promise.all([userA.post('/api/v1/assessments/self/INTERNATIONAL'), adminA.post('/api/v1/assessments/self/INTERNATIONAL')]);
      expect(twice[0].body.data.assessment.id).toBe(twice[1].body.data.assessment.id);
      expect(await AssessmentModel.countDocuments({ kind: 'SELF', acoId: userA.org._id })).toBe(2);
    } finally {
      await setTestCycleStatus(cycle.id, 'ASSESSMENT_OPEN');
    }
  });

  it('saves answers and section remarks through PATCH (validated at the edge and against the form) and submits only when both are complete', async () => {
    expectError(await userA.patch(`${path}/answers`).send({ answers: [{ questionId: domestic.q['Q.OPT'], rating: 7 }] }), 400, 'VALIDATION');
    expectError(await userA.patch(`${path}/answers`).send({ answers: [{ questionId: domestic.q['Q.OPT'], rating: 4, extra: 1 }] }), 400, 'VALIDATION');
    expect((await userA.patch(`${path}/answers`).send({ answers: [{ questionId: domestic.q['Q.REQ'], rating: 4 }] })).status).toBe(200);
    expectError(await userA.patch(`${path}/answers`).send({ answers: [{ questionId: domestic.q['Q.REQ'], rating: 4, comment: 'x'.repeat(2001) }] }), 400, 'VALIDATION');

    const saved = await userA.patch(`${path}/answers`).send({
      answers: [
        { questionId: domestic.q['Q.OPT'], rating: 4 },
        { questionId: domestic.q['Q.REQ'], rating: 3, comment: 'Needs work' },
        { questionId: domestic.q['Q.NONE'], na: true },
      ],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ answered: 3, total: 5, pct: 60 });
    const reopened = (await userA.get(path)).body.data.draft;
    expect(reopened.assessment.lastSavedAt).toBe(saved.body.data.lastSavedAt);
    expect(reopened.answers).toContainEqual(expect.objectContaining({ questionId: domestic.q['Q.REQ'], comment: 'Needs work' }));

    expectError(await userA.post(`${path}/submit`), 412, 'PRECONDITION_FAILED');
    await userA.patch(`${path}/answers`).send({
      answers: [
        { questionId: domestic.q['Q.LOW'], rating: 5 },
        { questionId: domestic.q['Q.PLAIN'], rating: 2 },
        { questionId: domestic.q['Q.REQ'], rating: 3, comment: '   ' },
      ],
    });
    const infra = domestic.section['INFRA'];
    const proc = domestic.section['PROC'];
    expect(expectError(await userA.post(`${path}/submit`), 412, 'PRECONDITION_FAILED').details).toEqual({ missing: [], missingSectionRemarks: [infra, proc] });

    const remarks = `${path}/remarks`;
    expectError(await userA.patch(remarks).send({ sectionRemarks: [{ categoryId: infra, remark: 'x'.repeat(2001) }] }), 400, 'VALIDATION');
    expectError(await userA.patch(remarks).send({ sectionRemarks: [{ categoryId: proc, remark: 'One' }, { categoryId: proc, remark: 'Two' }] }), 400, 'VALIDATION');
    const remarked = await userA.patch(remarks).send({ sectionRemarks: [{ categoryId: infra, remark: 'Shed space is tight in the peak' }, { categoryId: proc, remark: '  Processes are clear ' }] });
    expect(remarked.status, JSON.stringify(remarked.body)).toBe(200);
    const done = await userA.post(`${path}/submit`);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ id: selfId, cycleId: null, status: 'SUBMITTED', progress: { answered: 5, total: 5, pct: 100 } });
    expect(submitted.at(-1)).toEqual({ assessmentId: selfId, cycleId: null, acoId: idString(userA.org._id), kind: 'SELF', surveyType: 'DOMESTIC', answerMode: 'SINGLE' });
    const audit = await AuditModel.findOne({ action: 'assessment.submitted', entityId: selfId }).lean();
    expect(audit?.actorEmail).toBe(userA.user.email);
    expect(idString(audit!.orgId!)).toBe(idString(userA.org._id));

    // Nothing is in progress any more; the submitted one is the latest.
    const after = (await userA.get(path)).body.data;
    expect(after).toMatchObject({ draft: null, lastSubmitted: { id: selfId, submittedAt: done.body.data.submittedAt, answerMode: 'SINGLE' } });
    expectError(await userA.patch(`${path}/answers`).send({ answers: [{ questionId: domestic.q['Q.OPT'], rating: 1 }] }), 404, 'NOT_FOUND');
    expectError(await userA.post(`${path}/submit`), 404, 'NOT_FOUND');
    // The operator may start another whenever it likes; the submitted one stays as it was.
    const next = await userA.post(path);
    expect(next.body.data.assessment.id).not.toBe(selfId);
    expect(next.body.data.answers).toEqual([]);
    expect((await AssessmentModel.findById(selfId).lean())?.status).toBe('SUBMITTED');
    await AssessmentModel.deleteOne({ _id: toId(next.body.data.assessment.id as string) });
  });

  it('is for operator users holding the task, and only for the survey types the operator runs', async () => {
    expectError(await superAdmin.get(path), 403, 'FORBIDDEN');
    const viewer = await t.asUser({ orgType: 'AIRPORT', roleCode: 'AIRPORT_VIEWER', orgCode: 'AIRPORT-DEL', airportIata: 'DEL' });
    expectError(await viewer.post(path), 403, 'FORBIDDEN');
    expectError(await adminB.get('/api/v1/assessments/self/BOTH'), 400, 'VALIDATION');
    expect((await adminB.get('/api/v1/assessments/self')).body.data).toEqual({ surveyTypes: ['DOMESTIC', 'INTERNATIONAL'] });
    await OrganisationModel.updateOne({ _id: adminB.org._id }, { $set: { operations: { domestic: true, international: false } } });
    try {
      expect((await adminB.get('/api/v1/assessments/self')).body.data).toEqual({ surveyTypes: ['DOMESTIC'] });
      expectError(await adminB.post('/api/v1/assessments/self/INTERNATIONAL'), 412, 'PRECONDITION_FAILED');
      expect((await adminB.get('/api/v1/assessments/self/DOMESTIC')).status).toBe(200);
    } finally {
      await OrganisationModel.updateOne({ _id: adminB.org._id }, { $set: { operations: { domestic: true, international: true } } });
    }
  });

  it('a cycle uses the latest self-assessment submitted before its assessment window closed, in its answer mode, keyed to its survey version', async () => {
    const acoA = idString(adminA.org._id);
    const selfRows = () => listSubmitted(cycle.id, acoA, 'SELF');
    // The one submitted above (SINGLE, the cycle's version) counts.
    expect((await selfRows()).map((row) => [row.id, row.surveyType, row.cycleId])).toEqual([[selfId, 'DOMESTIC', cycle.id]]);
    expect((await selfRows())[0]!.answers).toHaveLength(5);

    // Submitted after the window closed: not this cycle's.
    const closed = await AssessmentModel.findById(selfId).lean();
    await AssessmentModel.updateOne({ _id: toId(selfId) }, { $set: { submittedAt: new Date(Date.now() + 30 * 86_400_000) } });
    expect(await selfRows()).toEqual([]);
    await AssessmentModel.updateOne({ _id: toId(selfId) }, { $set: { submittedAt: closed!.submittedAt } });

    // Answered in the other mode: not this cycle's either.
    await AssessmentModel.updateOne({ _id: toId(selfId) }, { $set: { answerMode: 'IMPORT_EXPORT' } });
    expect(await selfRows()).toEqual([]);
    await AssessmentModel.updateOne({ _id: toId(selfId) }, { $set: { answerMode: 'SINGLE' } });

    // A later one on a newer survey version wins, its answers moved to the cycle's question ids by code.
    const v2 = await createTestSurvey('DOMESTIC', 2);
    try {
      const later = await adminA.post(path);
      expect(later.body.data.assessment.surveyId).toBe(v2.id);
      const laterId = later.body.data.assessment.id as string;
      await adminA.patch(`${path}/answers`).send({ answers: ['Q.LOW', 'Q.OPT', 'Q.REQ', 'Q.NONE', 'Q.PLAIN'].map((code) => ({ questionId: v2.q[code], rating: 1 })) });
      await adminA.patch(`${path}/remarks`).send({ sectionRemarks: [{ categoryId: v2.section['INFRA'], remark: 'Later' }, { categoryId: v2.section['PROC'], remark: 'Later' }] });
      expect((await adminA.post(`${path}/submit`)).status).toBe(200);
      const rows = await selfRows();
      expect(rows.map((row) => row.id)).toEqual([laterId]);
      expect(rows[0]!.answers.map((answer) => answer.questionId).sort()).toEqual(['Q.LOW', 'Q.OPT', 'Q.REQ', 'Q.NONE', 'Q.PLAIN'].map((code) => domestic.q[code]).sort());
      expect(rows[0]!.answers.every((answer) => answer.rating === 1)).toBe(true);
      await AssessmentModel.deleteOne({ _id: toId(laterId) });
    } finally {
      await SurveyModel.updateOne({ _id: toId(v2.id) }, { $set: { status: 'DRAFT' } });
    }
    expect((await selfRows()).map((row) => row.id)).toEqual([selfId]);
  });

  it('adopts a draft saved before self-assessments left the cycles, so no work is lost', async () => {
    const acoB = idString(adminB.org._id);
    const legacy = await AssessmentModel.create({
      cycleId: toId(cycle.id),
      acoId: adminB.org._id,
      airportId: toId(bom),
      surveyId: domestic.id,
      surveyType: 'DOMESTIC',
      kind: 'SELF',
      answerMode: 'SINGLE',
      userId: adminB.user._id,
      status: 'DRAFT',
      answers: [{ questionId: domestic.q['Q.OPT']!, rating: 3, na: false, comment: null, followUp: [] }],
      answeredCount: 1,
      questionCount: 5,
      startedAt: new Date(),
      lastSavedAt: new Date(),
    });
    const overview = await adminB.get(path);
    expect(overview.body.data.draft.assessment).toMatchObject({ id: idString(legacy._id), cycleId: cycle.id });
    expect(overview.body.data.draft.answers).toHaveLength(1);
    expect((await adminB.post(path)).body.data.assessment.id).toBe(idString(legacy._id));
    expect((await AssessmentModel.findById(legacy._id).lean())?.openSelfKey).toBe(`${acoB}:DOMESTIC`);
  });
});

describe('history, masking, tenancy and export', () => {
  let submittedB: string;

  beforeAll(async () => {
    // The customer-assessment tasks are not ACO_ADMIN defaults; these tests are about masking with them granted (without: the last block).
    await grantTasks('ACO_ADMIN', CUSTOMER_TASKS);
    // Save the self-assessment so identity and export checks exercise a visible draft.
    const self = await startSelf(ctxOf(adminB), 'DOMESTIC');
    await patchAnswers(self.assessment.id, [{ questionId: domestic.q['Q.OPT']!, rating: 4 }]);
    const internationalDraft = await getOrCreateForInvitation(invitation(cbCustomerA, idString(adminA.org._id), 'INTERNATIONAL'));
    await patchAnswers(internationalDraft.id, [{ questionId: international.q['Q.OPT']!, rating: 4 }]);
    const b = await getOrCreateForInvitation(invitation(customerB, idString(adminB.org._id)));
    submittedB = b.id;
    await patchAnswers(submittedB, [
      { questionId: domestic.q['Q.OPT']!, rating: 5 },
      { questionId: domestic.q['Q.REQ']!, rating: 4, comment: 'Good' },
      { questionId: domestic.q['Q.LOW']!, na: true },
      { questionId: domestic.q['Q.PLAIN']!, rating: 4 },
    ]);
    await remarkEverySection(submittedB);
    await submit({ audience: 'participant', subject: 'inv', claims: {}, expiresAt: new Date(Date.now() + 60_000) }, submittedB);
  });

  it('PLATFORM lists every assessment with full identity, filters and a 1 dp own score', async () => {
    const all = await superAdmin.get('/api/v1/assessments?sort=startedAt&pageSize=50');
    expect(all.status).toBe(200);
    expect(all.body.meta.total).toBe(await AssessmentModel.countDocuments({ $or: [{ status: 'SUBMITTED' }, { status: 'DRAFT', lastSavedAt: { $ne: null } }] }));
    const row = (all.body.data as { id: string; cycle: { code: string }; operator: { code: string }; assessorName: string; assessor: { revealed: boolean; email: string }; customerId: string; score: number }[]).find((r) => r.id === submittedB)!;
    expect(row).toMatchObject({
      cycle: { id: cycle.id, code: 'CSQ-2026-1', name: 'Cycle CSQ-2026-1' },
      operator: { code: 'ACO-B' },
      kind: 'CUSTOMER',
      surveyType: 'DOMESTIC',
      customerType: 'FF',
      customerId: customerB,
      assessorName: 'Dev Patel',
      assessorEmailMasked: 'd***@bombayfreight.test',
      assessor: { name: 'Dev Patel', email: 'dev@bombayfreight.test', revealed: true },
      status: 'SUBMITTED',
      progress: { answered: 4, total: 4, pct: 100 },
      score: 4.3,
    });
    expect(typeof row.score).toBe('number');

    const byStatus = await superAdmin.get('/api/v1/assessments?status=SUBMITTED');
    expect((byStatus.body.data as { status: string }[]).every((r) => r.status === 'SUBMITTED')).toBe(true);
    expect(byStatus.body.meta.total).toBe(3);
    const selfOnly = await superAdmin.get(`/api/v1/assessments?kind=SELF&cycleId=${cycle.id}`);
    expect((selfOnly.body.data as { kind: string }[]).map((r) => r.kind)).toEqual(['SELF', 'SELF']);
    const cb = await superAdmin.get('/api/v1/assessments?customerType=CB');
    expect(cb.body.meta.total).toBeGreaterThan(0);
    expect((cb.body.data as { customerType: string }[]).every((r) => r.customerType === 'CB')).toBe(true);
    const intl = await superAdmin.get('/api/v1/assessments?surveyType=INTERNATIONAL');
    // ACO-A's never-saved INTERNATIONAL self-assessment is excluded.
    expect(intl.body.meta.total).toBe(1);
    expect((intl.body.data as { surveyType: string }[]).every((r) => r.surveyType === 'INTERNATIONAL')).toBe(true);
    const acoB = await superAdmin.get(`/api/v1/assessments?acoId=${idString(adminB.org._id)}`);
    expect(acoB.body.meta.total).toBe(2);
    expect((acoB.body.data as { operator: { code: string } }[]).every((r) => r.operator.code === 'ACO-B')).toBe(true);
    expectError(await superAdmin.get('/api/v1/assessments?sort=answers'), 400, 'VALIDATION');
  });

  it('an operator sees no customer name or e-mail until the setting reveals identities; its own self-assessment is never hidden', async () => {
    const mine = await adminB.get('/api/v1/assessments');
    expect(mine.status).toBe(200);
    expect(mine.body.meta.total).toBe(2);
    expect((mine.body.data as { operator: { code: string } }[]).every((r) => r.operator.code === 'ACO-B')).toBe(true);
    const customer = (mine.body.data as { kind: string; assessorName: string | null; assessorEmailMasked: string | null; customerId: string | null; assessor: { name: string | null; email: string | null; revealed: boolean } }[]).find((r) => r.kind === 'CUSTOMER')!;
    expect(customer).toMatchObject({ assessorName: null, assessorEmailMasked: null, customerId: null, assessor: { name: null, email: null, revealed: false } });
    // Hidden means not sent at all, not even initials.
    expect(JSON.stringify(mine.body)).not.toMatch(/Dev Patel|D\*\*\* P\*\*\*|bombayfreight/);
    const self = (mine.body.data as { kind: string; assessorName: string; assessor: { revealed: boolean } }[]).find((r) => r.kind === 'SELF')!;
    expect(self).toMatchObject({ assessorName: adminB.user.name, assessor: { revealed: true } });

    const one = await adminB.get(`/api/v1/assessments/${submittedB}`);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ assessorName: null, assessorEmailMasked: null, customerId: null, assessor: { name: null, email: null, revealed: false } });
    expect(one.body.data.survey).toEqual({ id: domestic.id, code: 'DOMESTIC', name: 'DOMESTIC test survey', version: 1, status: 'PUBLISHED' });
    expect(one.body.data.answers).toEqual([
      expect.objectContaining({ code: 'Q.LOW', text: 'Question Q.LOW', category: expect.objectContaining({ code: 'INFRA' }), subcategory: null, rating: null, na: true }),
      expect.objectContaining({ code: 'Q.OPT', subcategory: expect.objectContaining({ code: 'STORAGE' }), rating: 5, na: false }),
      expect.objectContaining({ code: 'Q.REQ', rating: 4, comment: 'Good' }),
      expect.objectContaining({ code: 'Q.PLAIN', category: expect.objectContaining({ code: 'PROC' }), rating: 4 }),
    ]);
    expect(one.body.data.sectionRemarks).toEqual([
      { categoryId: domestic.section['INFRA'], remark: 'Remarks on Infrastructure' },
      { categoryId: domestic.section['PROC'], remark: 'Remarks on Processes' },
    ]);

    expect((await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: true })).status).toBe(200);
    try {
      const revealed = await adminB.get(`/api/v1/assessments/${submittedB}`);
      expect(revealed.body.data).toMatchObject({
        assessorName: 'Dev Patel',
        assessorEmailMasked: 'd***@bombayfreight.test',
        customerId: customerB,
        assessor: { email: 'dev@bombayfreight.test', revealed: true },
      });
    } finally {
      await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: false });
    }
  });

  it('an anonymous customer stays unnamed to the operator even when the setting reveals identities; platform staff still see who answered', async () => {
    await AssessmentModel.updateOne({ _id: toId(submittedB) }, { $set: { anonymous: true } });
    expect((await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: true })).status).toBe(200);
    try {
      const hidden = await adminB.get(`/api/v1/assessments/${submittedB}`);
      expect(hidden.body.data).toMatchObject({ anonymous: true, assessorName: null, assessorEmailMasked: null, customerId: null, assessor: { name: null, email: null, revealed: false } });
      expect(JSON.stringify((await adminB.get('/api/v1/assessments')).body)).not.toMatch(/Dev Patel|bombayfreight/);
      const platform = await superAdmin.get(`/api/v1/assessments/${submittedB}`);
      expect(platform.body.data).toMatchObject({ anonymous: true, assessorName: 'Dev Patel', customerId: customerB, assessor: { revealed: true } });
    } finally {
      await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: false });
      await AssessmentModel.updateOne({ _id: toId(submittedB) }, { $set: { anonymous: false } });
    }
  });

  it('cross-tenant reads are 404; an airport organisation granted the task sees the operators at its airport', async () => {
    expectError(await adminA.get(`/api/v1/assessments/${submittedB}`), 404, 'NOT_FOUND');
    expectError(await adminA.get(`/api/v1/assessments/${idString(newId())}`), 404, 'NOT_FOUND');
    expectError(await adminA.get('/api/v1/assessments/nope'), 400, 'VALIDATION');
    const listA = await adminA.get(`/api/v1/assessments?acoId=${idString(adminB.org._id)}`);
    expect(listA.body.meta.total).toBe(0);
    expect((await userA.get('/api/v1/assessments')).status).toBe(403);
    expect((await t.anon.get('/api/v1/assessments')).status).toBe(401);

    await grantTasks('AIRPORT_VIEWER', ['assessments.view']);
    const viewer = await t.asUser({ orgType: 'AIRPORT', roleCode: 'AIRPORT_VIEWER', orgCode: 'AIRPORT-DEL', airportIata: 'DEL' });
    const atDel = await viewer.get('/api/v1/assessments');
    expect(atDel.status).toBe(200);
    expect(atDel.body.meta.total).toBeGreaterThan(0);
    const rows = atDel.body.data as { operator: { code: string }; kind: string; assessor: { revealed: boolean } }[];
    expect(rows.every((r) => r.operator.code === 'ACO-A')).toBe(true);
    // Not a platform role: customer identities stay masked for the airport too.
    expect(rows.filter((r) => r.kind === 'CUSTOMER').every((r) => !r.assessor.revealed)).toBe(true);
    expectError(await viewer.get(`/api/v1/assessments/${submittedB}`), 404, 'NOT_FOUND');
  });

  it('exports a cycle as CSV, one line per assessment and form question with its section’s remark, within scope', async () => {
    const res = await superAdmin.get(`/api/v1/assessments/export?cycleId=${cycle.id}&status=SUBMITTED`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('assessments-CSQ-2026-1.csv');
    const lines = res.text.trim().split('\n');
    expect(lines[0]).toBe('assessmentId,cycle,operator,kind,surveyType,customerType,assessorName,assessorEmail,status,submittedAt,score,category,subcategory,questionCode,question,rating,na,comment,followUp,answerMode,direction,importScore,exportScore,sectionRemark');
    // Three SUBMITTED assessments: FF customer (4 questions) + SELF (5) of ACO-A, FF customer (4) of ACO-B.
    expect(lines).toHaveLength(1 + 4 + 5 + 4);
    expect(lines.find((line) => line.includes(submittedB) && line.includes('Q.REQ'))).toContain('Dev Patel,dev@bombayfreight.test,SUBMITTED');
    // Long format: every line of a section repeats its remark.
    const linesOfB = lines.filter((line) => line.includes(submittedB));
    expect(linesOfB.filter((line) => line.includes(',INFRA,')).every((line) => line.endsWith(',Remarks on Infrastructure'))).toBe(true);
    expect(linesOfB.find((line) => line.includes('Q.PLAIN'))).toMatch(/,PROC,.*,Remarks on Processes$/);

    const mine = await adminB.get(`/api/v1/assessments/export?cycleId=${cycle.id}`);
    const myLines = mine.text.trim().split('\n').slice(1);
    expect(myLines).toHaveLength(4 + 5);
    expect(myLines.every((line) => line.includes(',ACO-B,'))).toBe(true);
    // The operator's export leaves a hidden customer's name and e-mail empty.
    expect(myLines.find((line) => line.includes('Q.REQ') && line.includes('CUSTOMER'))).toContain(',CUSTOMER,DOMESTIC,FF,,,SUBMITTED,');
    expect(mine.text).not.toMatch(/Dev Patel|bombayfreight/);
    expectError(await superAdmin.get('/api/v1/assessments/export'), 400, 'VALIDATION');
    expectError(await adminB.get(`/api/v1/assessments/export?cycleId=${idString(newId())}`), 404, 'NOT_FOUND');
  });

  describe('the customer-assessment tasks', () => {
    interface Row {
      id: string;
      kind: string;
      assessorName: string | null;
      assessorEmailMasked: string | null;
      customerId: string | null;
      assessor: { name: string | null; email: string | null; revealed: boolean };
      score: number | null;
    }
    const HIDDEN = { assessorName: null, assessorEmailMasked: null, customerId: null, assessor: { name: null, email: null, revealed: false } };
    const customerRowOf = async (user: TestUser): Promise<Row> => ((await user.get(`/api/v1/assessments?cycleId=${cycle.id}&kind=CUSTOMER&acoId=${idString(adminB.org._id)}`)).body.data as Row[]).find((row) => row.id === submittedB)!;
    const withRevealSetting = async (check: () => Promise<void>): Promise<void> => {
      expect((await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: true })).status).toBe(200);
      try {
        await check();
      } finally {
        await superAdmin.patch('/api/v1/settings').send({ revealAssessorIdentity: false });
      }
    };

    beforeAll(() => revokeTasks('ACO_ADMIN', CUSTOMER_TASKS));

    it('ACFI_ANALYST holds both by default: who answered, the score, the return and the customer export', async () => {
      const analyst = await t.asUser({ orgType: 'ACFI', roleCode: 'ACFI_ANALYST' });
      expect((await analyst.get('/api/v1/me')).body.data.active.tasks).toEqual(expect.arrayContaining(CUSTOMER_TASKS));
      expect(await customerRowOf(analyst)).toMatchObject({ assessorName: 'Dev Patel', customerId: customerB, assessor: { revealed: true }, score: 4.3 });
      expect((await analyst.get(`/api/v1/assessments/${submittedB}`)).status).toBe(200);
      const csv = await analyst.get(`/api/v1/assessments/export?cycleId=${cycle.id}&kind=CUSTOMER`);
      expect(csv.status).toBe(200);
      expect(csv.text).toContain('Dev Patel,dev@bombayfreight.test,SUBMITTED');
    });

    it('without them an operator still lists its customer assessments, anonymous and unscored even with identities revealed, and their return is 403', async () => {
      expect(await customerRowOf(adminB)).toMatchObject({ ...HIDDEN, score: null });
      // The 403 carries nothing of the return, its section remarks included.
      const refused = await adminB.get(`/api/v1/assessments/${submittedB}`);
      expectError(refused, 403, 'FORBIDDEN');
      expect(JSON.stringify(refused.body)).not.toContain('Remarks on');
      await withRevealSetting(async () => {
        expect(await customerRowOf(adminB)).toMatchObject({ ...HIDDEN, score: null });
        expectError(await adminB.get(`/api/v1/assessments/${submittedB}`), 403, 'FORBIDDEN');
      });
      // Out of scope stays 404, never 403.
      expectError(await adminA.get(`/api/v1/assessments/${submittedB}`), 404, 'NOT_FOUND');
    });

    it('the operator’s own self-assessments are not affected: assessor, score and return', async () => {
      const rows = (await adminA.get(`/api/v1/assessments?cycleId=${cycle.id}&kind=SELF&surveyType=DOMESTIC`)).body.data as Row[];
      expect(rows).toHaveLength(1);
      // Ravi Kumar rated 4, 3, NA, 5 and 2.
      expect(rows[0]).toMatchObject({ assessorName: 'Ravi Kumar', assessor: { name: 'Ravi Kumar', revealed: true }, score: 3.5 });
      const one = await adminA.get(`/api/v1/assessments/${rows[0]!.id}`);
      expect(one.status).toBe(200);
      expect(one.body.data).toMatchObject({ kind: 'SELF', assessorName: 'Ravi Kumar', score: 3.5 });
      expect(one.body.data.answers).toHaveLength(5);
    });

    it('identity needs assessments.details and then a platform role or the setting; scores are a task of their own', async () => {
      await grantTasks('ACO_ADMIN', ['assessments.details']);
      try {
        // Details alone: the return opens, the identity stays hidden until the setting reveals it, the score stays hidden.
        expect(await customerRowOf(adminB)).toMatchObject({ ...HIDDEN, score: null });
        expect((await adminB.get(`/api/v1/assessments/${submittedB}`)).body.data).toMatchObject({ ...HIDDEN, score: null });
        await withRevealSetting(async () => {
          expect(await customerRowOf(adminB)).toMatchObject({ assessorName: 'Dev Patel', assessorEmailMasked: 'd***@bombayfreight.test', customerId: customerB, assessor: { revealed: true }, score: null });
        });
      } finally {
        await revokeTasks('ACO_ADMIN', ['assessments.details']);
      }

      // A platform role without details: scored, but anonymous.
      await revokeTasks('ACFI_ANALYST', ['assessments.details']);
      try {
        const analyst = await t.asUser({ orgType: 'ACFI', roleCode: 'ACFI_ANALYST' });
        expect(await customerRowOf(analyst)).toMatchObject({ ...HIDDEN, score: 4.3 });
        expectError(await analyst.get(`/api/v1/assessments/${submittedB}`), 403, 'FORBIDDEN');
      } finally {
        await grantTasks('ACFI_ANALYST', ['assessments.details']);
      }
    });

    it('the export without details: kind=CUSTOMER is 403, otherwise self-assessments only; with details but no scores the customer lines carry no score', async () => {
      expectError(await adminB.get(`/api/v1/assessments/export?cycleId=${cycle.id}&kind=CUSTOMER`), 403, 'FORBIDDEN');
      for (const kind of ['', '&kind=SELF']) {
        const res = await adminB.get(`/api/v1/assessments/export?cycleId=${cycle.id}${kind}`);
        expect(res.status).toBe(200);
        const lines = res.text.trim().split('\n').slice(1);
        // ACO-B's DOMESTIC self-assessment, five questions; no customer line, so no customer remark either.
        expect(lines).toHaveLength(5);
        expect(lines.every((line) => line.includes(',ACO-B,SELF,'))).toBe(true);
        expect(res.text).not.toContain('Remarks on');
      }

      await grantTasks('ACO_ADMIN', ['assessments.details']);
      try {
        const res = await adminB.get(`/api/v1/assessments/export?cycleId=${cycle.id}&kind=CUSTOMER`);
        expect(res.status).toBe(200);
        const lines = res.text.trim().split('\n').slice(1);
        expect(lines).toHaveLength(4);
        // The score column (the 11th) is empty; the ratings are there.
        expect(lines.map((line) => line.split(',')[10])).toEqual(['', '', '', '']);
        expect(lines.find((line) => line.includes('Q.OPT'))).toContain(',5,false,');
        // With details, the customer lines carry their section remarks.
        expect(lines.find((line) => line.includes('Q.OPT'))).toMatch(/,Remarks on Infrastructure$/);
        expect((await adminB.get(`/api/v1/assessments/${submittedB}`)).body.data.sectionRemarks).toHaveLength(2);
      } finally {
        await revokeTasks('ACO_ADMIN', ['assessments.details']);
      }
    });
  });
});

describe('history order', () => {
  const MINUTE = 60_000;
  let order: TestCycle;
  const ids: Record<string, string> = {};

  /** One customer assessment of ACO-A in the order cycle, its dates set as given. */
  async function assessmentAt(name: string, at: { startedAt: Date; submittedAt?: Date; lastSavedAt?: Date | null }): Promise<void> {
    const created = await getOrCreateForInvitation(invitation(ffCustomerA, idString(adminA.org._id), 'DOMESTIC', order.id));
    ids[name] = created.id;
    await AssessmentModel.updateOne(
      { _id: toId(created.id) },
      { $set: { startedAt: at.startedAt, status: at.submittedAt ? 'SUBMITTED' : 'DRAFT', submittedAt: at.submittedAt ?? null, lastSavedAt: at.lastSavedAt ?? null } },
    );
  }

  const names = (rows: { id: string }[]) => rows.map((row) => Object.keys(ids).find((name) => ids[name] === row.id));

  beforeAll(async () => {
    order = await createTestCycle({
      code: 'ORDER-2026',
      status: 'ASSESSMENT_OPEN',
      surveyVersions: { DOMESTIC: domestic.id, INTERNATIONAL: international.id },
      participants: [{ org: adminA.org, surveyTypes: ['DOMESTIC', 'INTERNATIONAL'] }],
    });
    // ACO-A's self-assessment would belong to this cycle too (the cycle uses it); these checks are about the customer rows.
    await AssessmentModel.deleteMany({ kind: 'SELF', acoId: adminA.org._id });
    const now = Date.now();
    // Explicit start times keep the default order independent of test execution speed.
    await assessmentAt('submittedHourAgo', { startedAt: new Date(now - 180 * MINUTE), submittedAt: new Date(now - 60 * MINUTE), lastSavedAt: new Date(now - 120 * MINUTE) });
    await assessmentAt('draftSavedJustNow', { startedAt: new Date(now - 150 * MINUTE), lastSavedAt: new Date(now - 5 * MINUTE) });
    await assessmentAt('submittedLatest', { startedAt: new Date(now - 120 * MINUTE), submittedAt: new Date(now - 10 * MINUTE), lastSavedAt: new Date(now - 11 * MINUTE) });
    await assessmentAt('draftNeverSaved', { startedAt: new Date(now - 110 * MINUTE), lastSavedAt: null });
    await assessmentAt('submittedHourAgoToo', { startedAt: new Date(now - 100 * MINUTE), submittedAt: new Date(now - 60 * MINUTE), lastSavedAt: new Date(now - 90 * MINUTE) });
    await assessmentAt('draftSavedEarlier', { startedAt: new Date(now - 70 * MINUTE), lastSavedAt: new Date(now - 30 * MINUTE) });
  });

  it('lists both statuses together by the date shown (submitted, else last saved), newest first, by default; carries each row’s last save', async () => {
    const res = await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}`);
    expect(res.status).toBe(200);
    expect(names(res.body.data)).toEqual(['draftSavedJustNow', 'submittedLatest', 'draftSavedEarlier', 'submittedHourAgoToo', 'submittedHourAgo']);
    expect(res.body.meta.total).toBe(5);
    const draft = (res.body.data as { id: string; lastSavedAt: string | null; submittedAt: string | null; answerMode: string }[]).find((row) => row.id === ids['draftSavedJustNow']);
    expect(draft).toMatchObject({ submittedAt: null, answerMode: 'SINGLE' });
    expect(draft?.lastSavedAt).toBe((await AssessmentModel.findById(ids['draftSavedJustNow']).lean())?.lastSavedAt?.toISOString());
    expect(names(res.body.data)).not.toContain('draftNeverSaved');
    expect(names((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&sort=-activityAt`)).body.data)).toEqual(names(res.body.data));
    // By start (no longer the default) when asked.
    expect(names((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&sort=-startedAt`)).body.data)).toEqual(['draftSavedEarlier', 'submittedHourAgoToo', 'submittedLatest', 'draftSavedJustNow', 'submittedHourAgo']);
    // Explicit submission sorting retains its existing behavior.
    expect(names((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&sort=-submittedAt`)).body.data)).toEqual(['submittedLatest', 'submittedHourAgoToo', 'submittedHourAgo', 'draftSavedJustNow', 'draftSavedEarlier']);
  });

  it('filters each status before pagination, reports filtered totals, and restores both when omitted', async () => {
    for (const [status, expected] of [
      ['SUBMITTED', ['submittedLatest', 'submittedHourAgoToo', 'submittedHourAgo']],
      ['DRAFT', ['draftSavedJustNow', 'draftSavedEarlier']],
    ] as const) {
      const paged: (string | undefined)[] = [];
      for (const page of [1, 2]) {
        const res = await adminA.get(`/api/v1/assessments?cycleId=${order.id}&kind=CUSTOMER&surveyType=DOMESTIC&customerType=FF&status=${status}&pageSize=2&page=${page}`);
        expect(res.status).toBe(200);
        expect(res.body.meta).toEqual({ page, pageSize: 2, total: expected.length });
        expect(res.body.data).toHaveLength(page === 1 ? 2 : expected.length - 2);
        for (const row of res.body.data) {
          expect(row).toMatchObject({ status, kind: 'CUSTOMER', surveyType: 'DOMESTIC', customerType: 'FF', customerId: null, assessor: { revealed: false } });
        }
        paged.push(...names(res.body.data));
      }
      expect(paged).toEqual(expected);
    }
    const restored = await adminA.get(`/api/v1/assessments?cycleId=${order.id}`);
    expect(restored.body.meta.total).toBe(5);
    expect(names(restored.body.data)).toEqual(['draftSavedJustNow', 'submittedLatest', 'draftSavedEarlier', 'submittedHourAgoToo', 'submittedHourAgo']);
    const otherOperator = await adminB.get(`/api/v1/assessments?cycleId=${order.id}&status=DRAFT`);
    expect(otherOperator.body.data).toEqual([]);
    expect(otherOperator.body.meta.total).toBe(0);
  });

  it('keeps the drafts after the submitted rows when sorted oldest submission first', async () => {
    const res = await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&sort=submittedAt`);
    expect(names(res.body.data)).toEqual(['submittedHourAgo', 'submittedHourAgoToo', 'submittedLatest', 'draftSavedEarlier', 'draftSavedJustNow']);
  });

  it('pages through the same order without a row missing or repeated, and sorts by the last save on request', async () => {
    const all = names((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}`)).body.data);
    const paged: (string | undefined)[] = [];
    for (const page of [1, 2, 3]) paged.push(...names((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&pageSize=2&page=${page}`)).body.data));
    expect(paged).toEqual(all);
    const bySave = await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&sort=-lastSavedAt`);
    expect(names(bySave.body.data)).toEqual(['draftSavedJustNow', 'submittedLatest', 'draftSavedEarlier', 'submittedHourAgoToo', 'submittedHourAgo']);
  });

  it('gives a draft no score in the list, the return or the export until it is submitted; its answers are still there', async () => {
    const id = ids['draftSavedEarlier']!;
    await patchAnswers(id, [
      { questionId: domestic.q['Q.OPT']!, rating: 5 },
      { questionId: domestic.q['Q.PLAIN']!, rating: 2 },
    ]);
    const row = ((await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}`)).body.data as { id: string }[]).find((r) => r.id === id);
    expect(row).toMatchObject({ status: 'DRAFT', progress: { answered: 2 }, score: null, importScore: null, exportScore: null });
    const one = await superAdmin.get(`/api/v1/assessments/${id}`);
    expect(one.body.data).toMatchObject({ status: 'DRAFT', score: null, importScore: null, exportScore: null });
    expect((one.body.data.answers as { code: string; rating: number | null }[]).find((a) => a.code === 'Q.OPT')?.rating).toBe(5);
    const csv = await superAdmin.get(`/api/v1/assessments/export?cycleId=${order.id}`);
    const lines = csv.text.trim().split('\n').slice(1).filter((line) => line.startsWith(id));
    expect(lines).toHaveLength(4);
    // The score column (the 11th) is empty on every line; the ratings (the 16th) are there.
    expect(lines.map((line) => line.split(',')[10])).toEqual(['', '', '', '']);
    expect(lines.map((line) => line.split(',')[15]).filter(Boolean).sort()).toEqual(['2', '5']);
    // The same answers once submitted (set by hand, as in this block): the mean of 5 and 2.
    await AssessmentModel.updateOne({ _id: toId(id) }, { $set: { status: 'SUBMITTED', submittedAt: new Date() } });
    try {
      expect((await superAdmin.get(`/api/v1/assessments/${id}`)).body.data).toMatchObject({ status: 'SUBMITTED', score: 3.5 });
    } finally {
      await AssessmentModel.updateOne({ _id: toId(id) }, { $set: { status: 'DRAFT', submittedAt: null } });
    }
  });

  it('shares saved-draft visibility with CSV, retains submissions without saves, and leaves drafts available for saving', async () => {
    const now = new Date();
    await assessmentAt('submittedWithoutSave', { startedAt: now, submittedAt: now, lastSavedAt: null });
    await assessmentAt('draftMissingSave', { startedAt: now });
    await AssessmentModel.updateOne({ _id: ids['draftMissingSave'] }, { $unset: { lastSavedAt: 1 } });
    const hiddenIds = [ids['draftNeverSaved'], ids['draftMissingSave']];
    const before = await AssessmentModel.find({ _id: { $in: hiddenIds } }).lean();
    const count = await AssessmentModel.countDocuments();
    for (const status of ['', 'DRAFT', 'SUBMITTED']) {
      const query = `cycleId=${order.id}${status ? `&status=${status}` : ''}`;
      const list = await superAdmin.get(`/api/v1/assessments?${query}`);
      expect(list.status).toBe(200);
      expect(list.body.meta.total).toBe(status === 'DRAFT' ? 2 : status === 'SUBMITTED' ? 4 : 6);
      const visibleIds = (list.body.data as { id: string }[]).map((row) => row.id);
      for (const id of hiddenIds) expect(visibleIds).not.toContain(id);
      if (status !== 'DRAFT') expect(visibleIds).toContain(ids['submittedWithoutSave']);
      const csv = await superAdmin.get(`/api/v1/assessments/export?${query}`);
      expect(csv.status).toBe(200);
      const exportedIds = [...new Set(csv.text.trim().split('\n').slice(1).map((line) => line.split(',')[0]))];
      expect(exportedIds.sort()).toEqual(visibleIds.sort());
    }
    expect(await AssessmentModel.countDocuments()).toBe(count);
    expect(await AssessmentModel.find({ _id: { $in: hiddenIds } }).lean()).toEqual(before);
    const id = ids['draftNeverSaved']!;
    expect((await getDraft(id)).status).toBe('DRAFT');
    expect((await superAdmin.get(`/api/v1/assessments/${id}`)).status).toBe(200);
    await patchAnswers(id, [{ questionId: domestic.q['Q.OPT']!, rating: 4 }]);
    const saved = await superAdmin.get(`/api/v1/assessments?cycleId=${order.id}&status=DRAFT`);
    expect(saved.body.meta.total).toBe(3);
    expect(saved.body.data).toContainEqual(expect.objectContaining({ id, lastSavedAt: expect.any(String) }));
    expect(await AssessmentModel.countDocuments()).toBe(count);
  });

  it('historySort puts the default order behind any requested key', () => {
    expect(historySort({ submittedAt: -1 })).toEqual({ status: -1, submittedAt: -1, lastSavedAt: -1, startedAt: -1, _id: -1 });
    expect(Object.keys(historySort({ submittedAt: 1 }))).toEqual(['status', 'submittedAt', 'lastSavedAt', 'startedAt', '_id']);
    expect(historySort({ submittedAt: 1 })).toMatchObject({ lastSavedAt: 1, startedAt: 1, _id: 1 });
    expect(historySort({ kind: 1 })).toEqual({ kind: 1, submittedAt: -1, lastSavedAt: -1, startedAt: -1, _id: -1 });
  });
});
