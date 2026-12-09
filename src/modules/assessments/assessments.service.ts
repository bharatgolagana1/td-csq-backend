import type { FilterQuery, Types } from 'mongoose';
import Papa from 'papaparse';

import type { LinkSession } from '../../core/auth/link.js';
import { assertScope, assertTask } from '../../core/auth/rbac.js';
import type { RequestContext } from '../../core/auth/session.js';
import { requestContextOf, systemContext, type AnyContext } from '../../core/auth/system.js';
import { withTransaction } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { emit, type CycleStatus, type SurveyType } from '../../core/events.js';
import { and } from '../../core/filters.js';
import { idString, toId } from '../../core/ids.js';
import { pageOf, parseSort, skipLimit, type Page, type SortSpec } from '../../core/pagination.js';
import { audit } from '../audit/audit.service.js';
import { findUserById } from '../identity/users.service.js';
import { findOrganisationsByIds } from '../organisations/organisations.service.js';
import { getSettingsDoc } from '../settings/settings.service.js';

import {
  sharedAnswers,
  sharedComments,
  answerDirections,
  answerKey,
  formQuestionPlaces,
  mergeAnswers,
  mergeSectionRemarks,
  missingSectionRemarks,
  ownScore,
  ownScoreByDirection,
  progressOf,
  readinessOf,
  validateAnswers,
  type AnswerInput,
  type AssessmentForm,
} from './assessments.form.js';
import { assessorView, maskEmail, revealsIdentity, type AssessorIdentity } from './assessments.identity.js';
import { AssessmentModel, type AnswerMode, type AssessmentDoc, type AssessmentKind, type CustomerType, type StoredAnswer, type StoredSectionRemark } from './assessments.model.js';
import type {
  AnswerDto,
  AssessmentDetailDto,
  AssessmentDto,
  AssessmentFormDto,
  AssessmentListQuery,
  DraftDto,
  ExportQuery,
  HistoryRowDto,
  PatchAnswersResult,
  PatchSectionRemarksResult,
  ReadinessDto,
  SectionRemarkDto,
  SectionRemarkInput,
  SelfAssessmentDto,
} from './assessments.schemas.js';
import { customerForm, customerRef, cycleRef, participantRef, selfForm, type CycleRef } from './assessments.sources.js';

/** A self-assessment may be opened, saved and submitted while the cycle is in one of these. */
export const SELF_OPEN_STATUSES: readonly CycleStatus[] = ['SAMPLING_OPEN', 'SAMPLING_CLOSED', 'ASSESSMENT_OPEN'];

// --- views ------------------------------------------------------------------

/** An assessment stored before answer modes existed has none: it was answered one rating per question. */
function answerModeOf(doc: Pick<AssessmentDoc, 'answerMode'>): AnswerMode {
  return doc.answerMode ?? 'SINGLE';
}

function toAnswerDto(answer: StoredAnswer): AnswerDto {
  return {
    questionId: answer.questionId,
    ...(answer.direction ? { direction: answer.direction } : {}),
    rating: answer.rating,
    na: answer.na,
    comment: answer.comment,
    followUp: [...answer.followUp],
  };
}

/** A document written before section remarks existed has none. */
function sectionRemarksOf(doc: Pick<AssessmentDoc, 'sectionRemarks'>): StoredSectionRemark[] {
  return doc.sectionRemarks ?? [];
}

function toSectionRemarkDto(entry: StoredSectionRemark): SectionRemarkDto {
  return { categoryId: entry.categoryId, remark: entry.remark };
}

/** The saved remarks in form order. */
function sectionRemarksInFormOrder(form: AssessmentForm, doc: AssessmentDoc): SectionRemarkDto[] {
  const byCategory = new Map(sectionRemarksOf(doc).map((entry) => [entry.categoryId, entry.remark]));
  return form.categories.flatMap((category) => {
    const remark = byCategory.get(category.id);
    return remark ? [{ categoryId: category.id, remark }] : [];
  });
}

export function toAssessmentDto(doc: AssessmentDoc): AssessmentDto {
  return {
    id: idString(doc._id),
    cycleId: idString(doc.cycleId),
    acoId: idString(doc.acoId),
    airportId: idString(doc.airportId),
    surveyId: doc.surveyId,
    surveyType: doc.surveyType,
    kind: doc.kind,
    answerMode: answerModeOf(doc),
    customerType: doc.customerType,
    invitationId: doc.invitationId ? idString(doc.invitationId) : null,
    userId: doc.userId ? idString(doc.userId) : null,
    status: doc.status,
    progress: progressOf(doc.answeredCount, doc.questionCount),
    startedAt: doc.startedAt.toISOString(),
    lastSavedAt: doc.lastSavedAt?.toISOString() ?? null,
    submittedAt: doc.submittedAt?.toISOString() ?? null,
  };
}

async function requireAssessment(id: string): Promise<AssessmentDoc> {
  const doc = await AssessmentModel.findById(toId(id, 'assessmentId')).lean<AssessmentDoc>();
  if (!doc) throw new AppError('NOT_FOUND', 'Assessment not found');
  return doc;
}

/** The form this assessment answers: the customer's stakeholder form, or every active question for SELF. */
async function formFor(doc: AssessmentDoc): Promise<AssessmentForm> {
  if (doc.kind === 'SELF') return selfForm(doc.surveyId);
  if (doc.customerType === null) throw new AppError('INTERNAL', 'Customer assessment without a customer type');
  return customerForm(doc.surveyId, doc.customerType);
}

function pinnedSurveyId(cycle: CycleRef, surveyType: SurveyType): string {
  const surveyId = cycle.surveyVersions[surveyType];
  if (!surveyId) throw new AppError('PRECONDITION_FAILED', `Cycle ${cycle.code} has no published ${surveyType} survey`, { surveyType });
  return surveyId;
}

/** What is left before the assessment can be submitted: unanswered slots and sections without a remark. */
function readinessView(form: AssessmentForm, doc: AssessmentDoc): ReadinessDto {
  const answers = readinessOf(form, doc.answers, answerModeOf(doc));
  const remarks = missingSectionRemarks(form, sectionRemarksOf(doc));
  return { ...answers, missingSectionRemarks: remarks, complete: answers.complete && remarks.length === 0 };
}

/** The surveys' form unchanged, with the assessment and its progress against that form. */
function formView(doc: AssessmentDoc, form: AssessmentForm): AssessmentFormDto {
  const readiness = readinessOf(form, doc.answers, answerModeOf(doc));
  return { assessment: toAssessmentDto(doc), ...form, progress: progressOf(readiness.answered, readiness.total) };
}

// --- participant flow (called by the invitations public routes) ---------------

/** What the invitations module hands over: a lean invitation document or its DTO. */
export interface InvitationForAssessment {
  _id?: Types.ObjectId | string;
  id?: string;
  cycleId: Types.ObjectId | string;
  acoId: Types.ObjectId | string;
  customerId: Types.ObjectId | string;
  surveyType: SurveyType;
}

function invitationIdOf(invitation: InvitationForAssessment): string {
  const id = invitation._id ?? invitation.id;
  if (id === undefined) throw new AppError('INTERNAL', 'Invitation without an id');
  return idString(id);
}

/**
 * One assessment per invitation, created on first access and returned as-is
 * afterwards. Pins the survey version the cycle published for the survey
 * type, the customer's stakeholder type (FF / CB), which decides the form, and
 * the cycle's answer mode, which decides how often each question is answered.
 */
export async function getOrCreateForInvitation(invitation: InvitationForAssessment): Promise<AssessmentDto> {
  const invitationId = toId(invitationIdOf(invitation), 'invitationId');
  const existing = await AssessmentModel.findOne({ invitationId }).lean<AssessmentDoc>();
  if (existing) return toAssessmentDto(existing);

  const cycleId = idString(invitation.cycleId);
  const acoId = idString(invitation.acoId);
  const customerId = idString(invitation.customerId);
  const cycle = await cycleRef(systemContext(`assessments: invitation ${idString(invitationId)}`), cycleId);
  const surveyId = pinnedSurveyId(cycle, invitation.surveyType);
  const participant = await participantRef(cycleId, acoId);
  if (!participant) throw new AppError('PRECONDITION_FAILED', 'Operator is not a participant of this cycle', { cycleId, acoId });
  const customer = await customerRef(acoId, customerId);
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found');
  const form = await customerForm(surveyId, customer.type);

  const doc = await AssessmentModel.findOneAndUpdate(
    { invitationId },
    {
      $setOnInsert: {
        cycleId: toId(cycleId),
        acoId: toId(acoId),
        airportId: toId(participant.airportId),
        surveyId,
        surveyType: invitation.surveyType,
        kind: 'CUSTOMER',
        answerMode: cycle.answerMode,
        customerId: toId(customerId),
        customerType: customer.type,
        invitationId,
        userId: null,
        status: 'DRAFT',
        answers: [],
        sectionRemarks: [],
        answeredCount: 0,
        questionCount: readinessOf(form, [], cycle.answerMode).total,
        startedAt: new Date(),
        lastSavedAt: null,
        submittedAt: null,
      },
    },
    { upsert: true, new: true },
  ).lean<AssessmentDoc | null>();
  if (!doc) throw new AppError('INTERNAL', 'Assessment upsert returned nothing');
  return toAssessmentDto(doc);
}

/** The form for the assessment's stakeholder type plus its progress — what the web form renders. */
export async function getForm(assessmentId: string): Promise<AssessmentFormDto> {
  const doc = await requireAssessment(assessmentId);
  return formView(doc, await formFor(doc));
}

export async function getDraft(assessmentId: string): Promise<DraftDto> {
  const doc = await requireAssessment(assessmentId);
  return {
    id: idString(doc._id),
    status: doc.status,
    answers: sharedAnswers(doc.answers).map(toAnswerDto),
    sectionRemarks: sectionRemarksOf(doc).map(toSectionRemarkDto),
    progress: progressOf(doc.answeredCount, doc.questionCount),
    lastSavedAt: doc.lastSavedAt?.toISOString() ?? null,
    submittedAt: doc.submittedAt?.toISOString() ?? null,
  };
}

/**
 * Autosave: validates each answer against the form (§7 "Form rules"), merges
 * by question, recounts and returns the progress. 412 once submitted.
 */
export async function patchAnswers(assessmentId: string, answers: readonly AnswerInput[]): Promise<PatchAnswersResult> {
  const doc = await requireAssessment(assessmentId);
  if (doc.status === 'SUBMITTED') throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted; answers are read-only');
  const form = await formFor(doc);
  const validation = validateAnswers(form, answers, answerModeOf(doc));
  if (!validation.ok) throw new AppError('VALIDATION', 'Invalid answers', { issues: validation.issues });

  const merged = mergeAnswers(doc.answers, validation.answers);
  const readiness = readinessOf(form, merged, answerModeOf(doc));
  const now = new Date();
  const updated = await AssessmentModel.findOneAndUpdate(
    { _id: doc._id, status: 'DRAFT' },
    { $set: { answers: merged, answeredCount: readiness.answered, questionCount: readiness.total, lastSavedAt: now } },
    { new: true },
  ).lean<AssessmentDoc | null>();
  if (!updated) throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted; answers are read-only');
  return { ...progressOf(readiness.answered, readiness.total), lastSavedAt: now.toISOString() };
}

/** A remark batch names each category once and only categories of the form (zod has bounded and trimmed the text). */
function sectionRemarkIssues(form: AssessmentForm, inputs: readonly SectionRemarkInput[]): { path: string; message: string }[] {
  const onForm = new Set(form.categories.map((category) => category.id));
  const seen = new Set<string>();
  return inputs.flatMap((input, index) => {
    const path = `sectionRemarks.${index}.categoryId`;
    if (!onForm.has(input.categoryId)) return [{ path, message: `category ${input.categoryId} is not on this form` }];
    if (seen.has(input.categoryId)) return [{ path, message: `category ${input.categoryId} appears twice in this batch` }];
    seen.add(input.categoryId);
    return [];
  });
}

/**
 * Autosave of the section remarks, apart from the answers: merges by
 * category (an empty remark clears the section's) and returns every saved
 * remark. 412 once submitted.
 */
export async function patchSectionRemarks(assessmentId: string, sectionRemarks: readonly SectionRemarkInput[]): Promise<PatchSectionRemarksResult> {
  const doc = await requireAssessment(assessmentId);
  if (doc.status === 'SUBMITTED') throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted; remarks are read-only');
  const issues = sectionRemarkIssues(await formFor(doc), sectionRemarks);
  if (issues.length > 0) throw new AppError('VALIDATION', 'Invalid section remarks', { issues });

  const merged = mergeSectionRemarks(sectionRemarksOf(doc), sectionRemarks);
  const now = new Date();
  const updated = await AssessmentModel.findOneAndUpdate(
    { _id: doc._id, status: 'DRAFT' },
    { $set: { sectionRemarks: merged, lastSavedAt: now } },
    { new: true },
  ).lean<AssessmentDoc | null>();
  if (!updated) throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted; remarks are read-only');
  return { sectionRemarks: sectionRemarksOf(updated).map(toSectionRemarkDto), lastSavedAt: now.toISOString() };
}

export async function readiness(assessmentId: string): Promise<ReadinessDto> {
  const doc = await requireAssessment(assessmentId);
  return readinessView(await formFor(doc), doc);
}

function isLinkSession(actor: RequestContext | LinkSession): actor is LinkSession {
  return 'audience' in actor;
}

/** The actor may act on this assessment: a participant link on its own CUSTOMER assessment; an operator on its own. */
function assertActorMayAccess(actor: RequestContext | LinkSession, doc: AssessmentDoc): void {
  if (isLinkSession(actor)) {
    const claimed = actor.claims['asg'];
    const ok = actor.audience === 'participant' && doc.kind === 'CUSTOMER' && (typeof claimed !== 'string' || claimed === idString(doc._id));
    if (!ok) throw new AppError('NOT_FOUND', 'Assessment not found');
    return;
  }
  const visible =
    actor.scope.kind === 'PLATFORM' || (actor.scope.kind === 'ACO' && actor.scope.acoId === idString(doc.acoId));
  if (!visible) throw new AppError('NOT_FOUND', 'Assessment not found');
}

/**
 * Locks the assessment: 412 unless every form question is answered and every
 * section has a remark (the details list both, `missing` and
 * `missingSectionRemarks`); sets SUBMITTED + submittedAt; emits
 * `assessment.submitted` inside the same transaction (invitations and cycles
 * react; a failing listener rolls the submit back); audits
 * `assessment.submitted`.
 */
export interface SubmitOptions {
  /** A customer's "Submit anonymously" (ignored on a SELF assessment). */
  anonymous?: boolean | undefined;
}

export async function submit(actor: RequestContext | LinkSession, assessmentId: string, options: SubmitOptions = {}): Promise<AssessmentDto> {
  const doc = await requireAssessment(assessmentId);
  assertActorMayAccess(actor, doc);
  if (doc.status === 'SUBMITTED') throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted');
  const ready = readinessView(await formFor(doc), doc);
  if (!ready.complete) {
    const details = { missing: ready.missing, missingSectionRemarks: ready.missingSectionRemarks };
    if (ready.missing.length > 0) throw new AppError('PRECONDITION_FAILED', `Answer every question before submitting (${ready.missing.length} left)`, details);
    throw new AppError('PRECONDITION_FAILED', `Add a remark to every section before submitting (${ready.missingSectionRemarks.length} left)`, details);
  }

  const ctx: AnyContext = isLinkSession(actor)
    ? systemContext(`participant link: invitation ${doc.invitationId ? idString(doc.invitationId) : '?'}`)
    : actor;
  const now = new Date();
  const updated = await withTransaction(async (session) => {
    const submitted = await AssessmentModel.findOneAndUpdate(
      { _id: doc._id, status: 'DRAFT' },
      { $set: { status: 'SUBMITTED', submittedAt: now, answeredCount: ready.answered, questionCount: ready.total, anonymous: doc.kind === 'CUSTOMER' && options.anonymous === true } },
      { new: true, session },
    ).lean<AssessmentDoc | null>();
    if (!submitted) throw new AppError('PRECONDITION_FAILED', 'Assessment already submitted');
    await emit(
      'assessment.submitted',
      {
        assessmentId: idString(doc._id),
        cycleId: idString(doc.cycleId),
        acoId: idString(doc.acoId),
        kind: doc.kind,
        surveyType: doc.surveyType,
        ...(doc.invitationId ? { invitationId: idString(doc.invitationId) } : {}),
      },
      { ctx, session },
    );
    return submitted;
  });

  await audit(requestContextOf(ctx), {
    action: 'assessment.submitted',
    entity: 'assessment',
    entityId: idString(doc._id),
    after: {
      kind: doc.kind,
      surveyType: doc.surveyType,
      cycleId: idString(doc.cycleId),
      invitationId: doc.invitationId ? idString(doc.invitationId) : null,
      answeredCount: ready.answered,
      questionCount: ready.total,
      submittedAt: now.toISOString(),
      anonymous: updated.anonymous === true,
    },
    orgId: idString(doc.acoId),
  });
  return toAssessmentDto(updated);
}

// --- self assessment --------------------------------------------------------

/**
 * The operator's SELF assessment for a cycle and survey type, created on
 * first access by the signed-in user. Only while the cycle is between
 * SAMPLING_OPEN and ASSESSMENT_OPEN, and only for a survey type the
 * operator takes part in.
 */
async function getOrCreateSelfDoc(ctx: RequestContext, cycleId: string, surveyType: SurveyType): Promise<AssessmentDoc> {
  assertScope(ctx, 'ACO');
  const acoId = ctx.org.id;
  const cycle = await cycleRef(ctx, cycleId);
  const participant = await participantRef(cycleId, acoId);
  if (!participant) throw new AppError('NOT_FOUND', 'Cycle not found');
  if (!participant.surveyTypes.includes(surveyType)) {
    throw new AppError('PRECONDITION_FAILED', `${ctx.org.code} does not take part in the ${surveyType} survey of this cycle`, { surveyType });
  }
  if (!SELF_OPEN_STATUSES.includes(cycle.status)) {
    throw new AppError('PRECONDITION_FAILED', `Self-assessment is not open while the cycle is ${cycle.status}`, { status: cycle.status });
  }
  const surveyId = pinnedSurveyId(cycle, surveyType);
  const key = { cycleId: toId(cycleId), acoId: toId(acoId), surveyType, kind: 'SELF' as const };
  const existing = await AssessmentModel.findOne(key).lean<AssessmentDoc>();
  if (existing) return existing;

  const form = await selfForm(surveyId);
  const doc = await AssessmentModel.findOneAndUpdate(
    key,
    {
      $setOnInsert: {
        ...key,
        answerMode: cycle.answerMode,
        airportId: toId(participant.airportId),
        surveyId,
        customerId: null,
        customerType: null,
        invitationId: null,
        userId: toId(ctx.user.id),
        status: 'DRAFT',
        answers: [],
        sectionRemarks: [],
        answeredCount: 0,
        questionCount: readinessOf(form, [], cycle.answerMode).total,
        startedAt: new Date(),
        lastSavedAt: null,
        submittedAt: null,
      },
    },
    { upsert: true, new: true },
  ).lean<AssessmentDoc | null>();
  if (!doc) throw new AppError('INTERNAL', 'Self-assessment upsert returned nothing');
  return doc;
}

export async function getOrCreateSelf(ctx: RequestContext, cycleId: string, surveyType: SurveyType): Promise<AssessmentDto> {
  return toAssessmentDto(await getOrCreateSelfDoc(ctx, cycleId, surveyType));
}

/** `GET /assessments/self/:cycleId/:surveyType`: form, progress, the saved answers and section remarks. */
export async function getSelfAssessment(ctx: RequestContext, cycleId: string, surveyType: SurveyType): Promise<SelfAssessmentDto> {
  const doc = await getOrCreateSelfDoc(ctx, cycleId, surveyType);
  const form = await selfForm(doc.surveyId);
  return { ...formView(doc, form), answers: sharedAnswers(doc.answers).map(toAnswerDto), sectionRemarks: sectionRemarksInFormOrder(form, doc) };
}

export async function patchSelfAnswers(
  ctx: RequestContext,
  cycleId: string,
  surveyType: SurveyType,
  answers: readonly AnswerInput[],
): Promise<PatchAnswersResult> {
  const doc = await getOrCreateSelfDoc(ctx, cycleId, surveyType);
  return patchAnswers(idString(doc._id), answers);
}

export async function patchSelfSectionRemarks(
  ctx: RequestContext,
  cycleId: string,
  surveyType: SurveyType,
  sectionRemarks: readonly SectionRemarkInput[],
): Promise<PatchSectionRemarksResult> {
  const doc = await getOrCreateSelfDoc(ctx, cycleId, surveyType);
  return patchSectionRemarks(idString(doc._id), sectionRemarks);
}

export async function submitSelf(ctx: RequestContext, cycleId: string, surveyType: SurveyType): Promise<AssessmentDto> {
  const doc = await getOrCreateSelfDoc(ctx, cycleId, surveyType);
  return submit(ctx, idString(doc._id));
}

// --- for scoring ------------------------------------------------------------

/** A SUBMITTED assessment as the scoring engine consumes it (`SubmittedAssessment` plus its identifiers). */
export interface SubmittedAssessmentView {
  id: string;
  cycleId: string;
  acoId: string;
  surveyType: SurveyType;
  kind: AssessmentKind;
  answerMode: AnswerMode;
  customerId: string | null;
  customerType?: CustomerType;
  submittedAt: string;
  /** With `direction` on an IMPORT_EXPORT assessment. */
  answers: AnswerDto[];
}

export async function listSubmitted(cycleId: string, acoId: string, kind?: AssessmentKind): Promise<SubmittedAssessmentView[]> {
  const filter: FilterQuery<AssessmentDoc> = { cycleId: toId(cycleId), acoId: toId(acoId), status: 'SUBMITTED' };
  if (kind) filter.kind = kind;
  const docs = await AssessmentModel.find(filter).sort({ submittedAt: 1 }).lean<AssessmentDoc[]>();
  return docs.map((doc) => ({
    id: idString(doc._id),
    cycleId: idString(doc.cycleId),
    acoId: idString(doc.acoId),
    surveyType: doc.surveyType,
    kind: doc.kind,
    answerMode: answerModeOf(doc),
    customerId: doc.customerId ? idString(doc.customerId) : null,
    ...(doc.customerType ? { customerType: doc.customerType } : {}),
    submittedAt: doc.submittedAt?.toISOString() ?? doc.updatedAt.toISOString(),
    answers: sharedAnswers(doc.answers).map(toAnswerDto),
  }));
}

// --- signed-in history ------------------------------------------------------

/** Assessments the caller may see: PLATFORM all; ACO its own; AIRPORT those of operators at its airport. */
function scopeFilter(ctx: RequestContext): FilterQuery<AssessmentDoc> {
  switch (ctx.scope.kind) {
    case 'PLATFORM':
      return {};
    case 'ACO':
      return { acoId: toId(ctx.scope.acoId) };
    case 'AIRPORT':
      return { airportId: toId(ctx.scope.airportId) };
  }
}

const UNKNOWN_CYCLE = (id: string): HistoryRowDto['cycle'] => ({ id, code: '?', name: 'Unknown cycle' });

async function cycleSummaries(ctx: RequestContext, docs: readonly AssessmentDoc[]): Promise<Map<string, HistoryRowDto['cycle']>> {
  const ids = [...new Set(docs.map((doc) => idString(doc.cycleId)))];
  const refs = await Promise.all(
    ids.map(async (id) => {
      try {
        const cycle = await cycleRef(ctx, id);
        return { id, code: cycle.code, name: cycle.name };
      } catch (error) {
        if (error instanceof AppError && error.code === 'NOT_FOUND') return UNKNOWN_CYCLE(id);
        throw error;
      }
    }),
  );
  return new Map(refs.map((ref) => [ref.id, ref]));
}

async function assessorIdentity(doc: AssessmentDoc): Promise<AssessorIdentity> {
  if (doc.kind === 'SELF') {
    const user = doc.userId ? await findUserById(doc.userId) : null;
    return { name: user?.name ?? null, email: user?.email ?? null };
  }
  const customer = doc.customerId ? await customerRef(idString(doc.acoId), idString(doc.customerId)) : null;
  return { name: customer?.contactPerson ?? customer?.name ?? null, email: customer?.email ?? null };
}

type OwnScores = Pick<HistoryRowDto, 'score' | 'importScore' | 'exportScore'>;

const NO_SCORES: OwnScores = { score: null, importScore: null, exportScore: null };

/** `score` on a SINGLE assessment, the import / export pair on an IMPORT_EXPORT one; a DRAFT has none until it is submitted. */
function ownScores(doc: AssessmentDoc): OwnScores {
  if (doc.status !== 'SUBMITTED') return NO_SCORES;
  if (answerModeOf(doc) === 'SINGLE') return { ...NO_SCORES, score: ownScore(doc.answers) };
  return { ...NO_SCORES, importScore: ownScoreByDirection(doc.answers, 'IMPORT'), exportScore: ownScoreByDirection(doc.answers, 'EXPORT') };
}

/** History rows; a customer's identity per `revealsIdentity` (never to an operator or airport when it answered anonymously), its scores only with `assessments.scores` (a self-assessment shows both), and only once SUBMITTED. */
async function toHistoryRows(ctx: RequestContext, docs: readonly AssessmentDoc[]): Promise<HistoryRowDto[]> {
  const reveal = revealsIdentity(ctx, await getSettingsDoc());
  const customerScores = ctx.tasks.has('assessments.scores');
  const [cycles, operators, identities] = await Promise.all([
    cycleSummaries(ctx, docs),
    findOrganisationsByIds(docs.map((doc) => doc.acoId)),
    Promise.all(docs.map(assessorIdentity)),
  ]);
  return docs.map((doc, index) => {
    const id = idString(doc._id);
    const acoId = idString(doc.acoId);
    const operator = operators.get(acoId);
    const identity = identities[index] ?? { name: null, email: null };
    // An anonymous customer is named to platform staff only, whatever the reveal setting.
    const revealed = doc.kind === 'SELF' || (reveal && (doc.anonymous !== true || ctx.scope.kind === 'PLATFORM'));
    const assessor = assessorView(identity, revealed);
    return {
      id,
      cycle: cycles.get(idString(doc.cycleId)) ?? UNKNOWN_CYCLE(idString(doc.cycleId)),
      operator: { id: acoId, code: operator?.code ?? '?', name: operator?.name ?? 'Unknown operator' },
      kind: doc.kind,
      surveyType: doc.surveyType,
      answerMode: answerModeOf(doc),
      customerType: doc.customerType,
      customerId: revealed && doc.customerId ? idString(doc.customerId) : null,
      assessorName: assessor.name,
      assessorEmailMasked: revealed && identity.email !== null ? maskEmail(identity.email) : null,
      assessor,
      anonymous: doc.anonymous === true,
      status: doc.status,
      progress: progressOf(doc.answeredCount, doc.questionCount),
      startedAt: doc.startedAt.toISOString(),
      lastSavedAt: doc.lastSavedAt?.toISOString() ?? null,
      submittedAt: doc.submittedAt?.toISOString() ?? null,
      ...(doc.kind === 'SELF' || customerScores ? ownScores(doc) : NO_SCORES),
    };
  });
}

/** `activityAt` is the date the history shows: `submittedAt` on a submitted row, `lastSavedAt` on a saved draft. */
const SORTABLE = ['activityAt', 'submittedAt', 'lastSavedAt', 'startedAt', 'status', 'kind', 'surveyType', 'customerType', 'createdAt'] as const;

/** Compatibility tie-breakers for requested sorts; `_id` keeps page boundaries stable. */
const HISTORY_ORDER: SortSpec = { submittedAt: -1, lastSavedAt: -1, startedAt: -1, _id: -1 };

/**
 * The history's sort: the requested keys, then compatibility tie-breakers.
 * Sorting by `submittedAt` (either way) keeps the drafts, which have none,
 * after every submitted row — `status` descending comes first, as
 * 'SUBMITTED' sorts after 'DRAFT' — and orders the drafts by their latest
 * save in the same direction.
 */
export function historySort(requested: SortSpec): SortSpec {
  const bySubmission = Object.keys(requested)[0] === 'submittedAt';
  const direction = requested['submittedAt'] ?? -1;
  const spec: SortSpec = bySubmission ? { status: -1, ...requested } : { ...requested };
  for (const [field, fallback] of Object.entries(HISTORY_ORDER)) {
    if (!(field in spec)) spec[field] = bySubmission ? direction : fallback;
  }
  return spec;
}

/** History includes submissions and saved drafts, never drafts merely opened. */
const HISTORY_FILTER: FilterQuery<AssessmentDoc> = {
  $or: [
    { status: 'SUBMITTED' },
    { status: 'DRAFT', lastSavedAt: { $exists: true, $ne: null } },
  ],
};

export async function listAssessments(ctx: RequestContext, query: AssessmentListQuery): Promise<Page<HistoryRowDto>> {
  const requested: FilterQuery<AssessmentDoc> = {};
  if (query.cycleId) requested.cycleId = toId(query.cycleId);
  if (query.acoId) requested.acoId = toId(query.acoId);
  if (query.kind) requested.kind = query.kind;
  if (query.status) requested.status = query.status;
  if (query.customerType) requested.customerType = query.customerType;
  if (query.surveyType) requested.surveyType = query.surveyType;
  const filter = and<AssessmentDoc>(scopeFilter(ctx), HISTORY_FILTER, requested);
  // Default: newest first by the date shown, submitted rows and saved drafts together.
  const sort = historySort(parseSort(query.sort, SORTABLE, '-activityAt'));
  const { skip, limit } = skipLimit(query);
  const [docs, total] = await Promise.all([
    AssessmentModel.aggregate<AssessmentDoc>([
      { $match: filter },
      { $addFields: { activityAt: { $ifNull: ['$submittedAt', '$lastSavedAt'] } } },
      { $sort: sort },
      { $skip: skip },
      { $limit: limit },
      { $project: { activityAt: 0 } },
    ]),
    AssessmentModel.countDocuments(filter),
  ]);
  return pageOf(await toHistoryRows(ctx, docs), total, query);
}

async function requireVisibleAssessment(ctx: RequestContext, id: string): Promise<AssessmentDoc> {
  const doc = await AssessmentModel.findOne(and<AssessmentDoc>(scopeFilter(ctx), { _id: toId(id) })).lean<AssessmentDoc>();
  if (!doc) throw new AppError('NOT_FOUND', 'Assessment not found');
  return doc;
}

/** Every form question with its answer; on an IMPORT_EXPORT assessment each question twice, IMPORT then EXPORT. */
function detailAnswers(form: AssessmentForm, answers: readonly StoredAnswer[], answerMode: AnswerMode): AssessmentDetailDto['answers'] {
  const comments = sharedComments(answers);
  const bySlot = new Map(answers.map((answer) => [answerKey(answer), answer]));
  const directions = answerDirections(answerMode);
  const places = formQuestionPlaces(form).flatMap((place) => directions.map((direction) => ({ ...place, direction })));
  return places.map(({ question, category, subcategory, direction }) => {
    const answer = bySlot.get(answerKey({ questionId: question.id, direction }));
    return {
      questionId: question.id,
      ...(direction ? { direction } : {}),
      code: question.code,
      text: question.text,
      category: { id: category.id, code: category.code, name: category.name },
      subcategory: subcategory ? { id: subcategory.id, code: subcategory.code, name: subcategory.name } : null,
      rating: answer?.rating ?? null,
      na: answer?.na ?? false,
      comment: comments.get(question.id) ?? null,
      followUp: answer ? [...answer.followUp] : [],
    };
  });
}

/** The read-only return: every form question with its answer, and the section remarks; identity masked per the setting. A customer's needs `assessments.details` (403). */
export async function getAssessment(ctx: RequestContext, id: string): Promise<AssessmentDetailDto> {
  const doc = await requireVisibleAssessment(ctx, id);
  if (doc.kind === 'CUSTOMER') assertTask(ctx, 'assessments.details');
  const [row] = await toHistoryRows(ctx, [doc]);
  if (!row) throw new AppError('INTERNAL', 'History row missing');
  const form = await formFor(doc);
  return { ...row, survey: form.survey, answers: detailAnswers(form, doc.answers, answerModeOf(doc)), sectionRemarks: sectionRemarksInFormOrder(form, doc) };
}

// --- export -----------------------------------------------------------------

export const EXPORT_COLUMNS = [
  'assessmentId',
  'cycle',
  'operator',
  'kind',
  'surveyType',
  'customerType',
  'assessorName',
  'assessorEmail',
  'status',
  'submittedAt',
  'score',
  'category',
  'subcategory',
  'questionCode',
  'question',
  'rating',
  'na',
  'comment',
  'followUp',
  'answerMode',
  'direction',
  'importScore',
  'exportScore',
  'sectionRemark',
] as const;

export interface CsvExport {
  fileName: string;
  csv: string;
}

/**
 * One CSV row per assessment and form question (long format; each row carries its category's remark), identities masked per the setting; a cycle out of scope is 404.
 * Customer rows carry every answer, so they need `assessments.details`: asking for `kind=CUSTOMER` without it is 403, and an export without a kind is the self-assessments only.
 */
export async function exportAssessmentsCsv(ctx: RequestContext, query: ExportQuery): Promise<CsvExport> {
  if (query.kind === 'CUSTOMER') assertTask(ctx, 'assessments.details');
  const kind = ctx.tasks.has('assessments.details') ? query.kind : 'SELF';
  const cycle = await cycleRef(ctx, query.cycleId);
  const requested: FilterQuery<AssessmentDoc> = { cycleId: toId(query.cycleId) };
  if (query.acoId) requested.acoId = toId(query.acoId);
  if (kind) requested.kind = kind;
  if (query.status) requested.status = query.status;
  const docs = await AssessmentModel.find(and<AssessmentDoc>(scopeFilter(ctx), HISTORY_FILTER, requested)).sort({ startedAt: 1 }).lean<AssessmentDoc[]>();
  const rows = await toHistoryRows(ctx, docs);

  const forms = new Map<string, AssessmentForm>();
  const data: (string | number | boolean | null)[][] = [];
  for (const [index, doc] of docs.entries()) {
    const row = rows[index];
    if (!row) continue;
    const formKey = `${doc.kind}:${doc.surveyId}:${doc.customerType ?? ''}`;
    let form = forms.get(formKey);
    if (!form) {
      form = await formFor(doc);
      forms.set(formKey, form);
    }
    const remarks = new Map(sectionRemarksOf(doc).map((entry) => [entry.categoryId, entry.remark]));
    for (const line of detailAnswers(form, doc.answers, answerModeOf(doc))) {
      data.push([
        row.id,
        row.cycle.code,
        row.operator.code,
        row.kind,
        row.surveyType,
        row.customerType,
        row.assessor.name,
        row.assessor.email,
        row.status,
        row.submittedAt,
        row.score,
        line.category.code,
        line.subcategory?.code ?? null,
        line.code,
        line.text,
        line.rating,
        line.na,
        line.comment,
        line.followUp.join(' | '),
        answerModeOf(doc),
        line.direction ?? null,
        row.importScore,
        row.exportScore,
        remarks.get(line.category.id) ?? null,
      ]);
    }
  }
  return {
    fileName: `assessments-${cycle.code.replace(/[^A-Za-z0-9_-]+/g, '_')}.csv`,
    csv: Papa.unparse({ fields: [...EXPORT_COLUMNS], data }, { newline: '\n' }),
  };
}
