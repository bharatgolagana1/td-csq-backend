// Where an assessment's cycle, participant, customer and form come from: the
// lower modules' exported service functions (WAVE1-BRIEF §2), reduced to the
// few fields assessments need so the rest of the module never sees their
// document shapes.
import type { AnyContext } from '../../core/auth/system.js';
import { AppError } from '../../core/errors.js';
import type { CycleStatus, SurveyType } from '../../core/events.js';
import { idString } from '../../core/ids.js';
import { getCustomer } from '../customers/customers.service.js';
import { getCycle, getParticipant, participantAcoIds, participationsOf } from '../cycles/cycles.service.js';
import { findOrganisationById } from '../organisations/organisations.service.js';
import { getFormForStakeholder, getSurveyTree, latestPublishedVersionIds } from '../surveys/surveys.service.js';

import { formFromStakeholderForm, formFromTree, type AssessmentForm } from './assessments.form.js';
import type { AnswerMode, CustomerType } from './assessments.model.js';

export interface CycleRef {
  id: string;
  code: string;
  name: string;
  status: CycleStatus;
  /** Copied onto every assessment of the cycle when it is created. */
  answerMode: AnswerMode;
  /** Survey version pinned per survey type at publish. */
  surveyVersions: Partial<Record<SurveyType, string | null>>;
  /** When the assessment window closes: the cycle uses the latest self-assessment submitted before it. */
  assessmentEnd: Date;
}

/** What an operator's self-assessment needs to know about the operator. */
export interface OperatorRef {
  airportId: string | null;
  /** The survey types it runs (its operations); both when none is recorded. */
  surveyTypes: SurveyType[];
}

export interface ParticipantRef {
  airportId: string;
  surveyTypes: SurveyType[];
}

export interface CustomerRef {
  id: string;
  name: string;
  contactPerson: string | null;
  email: string;
  type: CustomerType;
}

function nullOnNotFound(error: unknown): null {
  if (error instanceof AppError && error.code === 'NOT_FOUND') return null;
  throw error;
}

/** The cycle as the caller may see it (cycles scopes it; a cycle out of scope is a 404 there). */
export async function cycleRef(ctx: AnyContext, cycleId: string): Promise<CycleRef> {
  const cycle = await getCycle(ctx, cycleId);
  return {
    id: idString(cycle.id),
    code: cycle.code,
    name: cycle.name,
    status: cycle.status,
    answerMode: cycle.answerMode,
    surveyVersions: {
      ...(cycle.surveyVersions.DOMESTIC ? { DOMESTIC: idString(cycle.surveyVersions.DOMESTIC) } : {}),
      ...(cycle.surveyVersions.INTERNATIONAL ? { INTERNATIONAL: idString(cycle.surveyVersions.INTERNATIONAL) } : {}),
    },
    assessmentEnd: new Date(cycle.assessment.end.utc),
  };
}

export async function operatorRef(acoId: string): Promise<OperatorRef | null> {
  const org = await findOrganisationById(acoId);
  if (org?.type !== 'ACO') return null;
  const surveyTypes: SurveyType[] = [];
  if (org.operations.domestic) surveyTypes.push('DOMESTIC');
  if (org.operations.international) surveyTypes.push('INTERNATIONAL');
  return { airportId: org.airportId ? idString(org.airportId) : null, surveyTypes: surveyTypes.length > 0 ? surveyTypes : ['DOMESTIC', 'INTERNATIONAL'] };
}

/** The survey version a new self-assessment answers: the latest published one of the type. */
export async function publishedSurveyId(surveyType: SurveyType): Promise<string | null> {
  return (await latestPublishedVersionIds())[surveyType] ?? null;
}

/**
 * The answer mode of the latest cycle the operator takes part in with this
 * survey type (SINGLE when none), so a new self-assessment fits the cycles it
 * will count for.
 */
export async function latestAnswerMode(acoId: string, surveyType: SurveyType): Promise<AnswerMode> {
  return (await participationsOf(acoId, surveyType))[0]?.answerMode ?? 'SINGLE';
}

export async function participantRef(cycleId: string, acoId: string): Promise<ParticipantRef | null> {
  const participant = await getParticipant(cycleId, acoId).catch(nullOnNotFound);
  if (!participant) return null;
  return { airportId: idString(participant.airportId), surveyTypes: [...participant.surveyTypes] };
}

export async function customerRef(acoId: string, customerId: string): Promise<CustomerRef | null> {
  // A deleted customer's answers still show who gave them.
  const customer = await getCustomer(acoId, customerId, { includeDeleted: true }).catch(nullOnNotFound);
  if (!customer) return null;
  return { id: customer.id, name: customer.name, contactPerson: customer.contactPerson, email: customer.email, type: customer.type };
}

/** The form a customer of `type` fills in: the surveys module's stakeholder form (active questions aimed at that type, ordered). */
export async function customerForm(surveyId: string, type: CustomerType): Promise<AssessmentForm> {
  return formFromStakeholderForm(await getFormForStakeholder(surveyId, type));
}

/** The self-assessment form: every active question of the survey version. */
export async function selfForm(surveyId: string): Promise<AssessmentForm> {
  return formFromTree(await getSurveyTree(surveyId));
}

/** The operators taking part in a cycle (ids). */
export async function cycleOperatorIds(cycleId: string): Promise<string[]> {
  return participantAcoIds(cycleId);
}
