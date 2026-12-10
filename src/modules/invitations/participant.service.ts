// The public participant flow (ARCHITECTURE §6 "public participant flow", §7
// "Participant link"): a link token identifies the invitation, a one-time
// code proves the mailbox, and the link session that follows opens the
// assessment, which the assessments module owns. Every handler here runs
// under a system context scoped to the invitation's operator — there is no
// signed-in user — and an unknown token is a plain 404.
import type { LinkSession } from '../../core/auth/link.js';
import { systemContext, type SystemContext } from '../../core/auth/system.js';
import { AppError } from '../../core/errors.js';
import type { SurveyType } from '../../core/events.js';
import { idString } from '../../core/ids.js';
import { logger } from '../../core/logger.js';
import type { AssessmentFormDto, DraftDto, PatchAnswersResult, PatchSectionRemarksResult, ReadinessDto } from '../assessments/assessments.schemas.js';
import { send } from '../notifications/notifications.service.js';

import {
  afterFailedAttempt,
  canResend,
  evaluateOtpAttempt,
  OTP_POLICY,
  otpExpiresAt,
  summariseSends,
  type OtpAttemptBlock,
} from './domain/otpPolicy.js';
import { effectiveState, isExpired, isLive, transition, type InvitationState } from './domain/states.js';
import { generateOtp, hashOtp, maskEmail, maskName, otpMatches } from './domain/token.js';
import { invitationsConfig } from './invitations.config.js';
import { bySurveyType, getGroupByToken, otpScopeOf, surveyTypesLabel } from './invitations.group.js';
import { contactNameOf, operatorFacts } from './invitations.mail.js';
import { InvitationModel, type InvitationDoc } from './invitations.model.js';
import {
  assessmentDraft,
  assessmentForm,
  assessmentReadiness,
  bumpStarted,
  getOrCreateAssessment,
  patchAssessmentAnswers,
  patchAssessmentRemarks,
  submitAssessment,
} from './invitations.peers.js';
import type { AnswersInput, OtpDto, ParticipantStatusDto, RemarksInput, SubmitDto, SubmitInput, VerifyDto } from './invitations.schemas.js';
import { requireCycle } from './invitations.service.js';
import { otpIpLimiter } from './otp-limiter.js';

/** The participant link session lives 12 hours (§6 `/verify`). */
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

/** What the system does on a participant's behalf; the operator it may touch is spelled out. */
export interface ParticipantContext extends SystemContext {
  readonly invitationId: string;
  readonly acoId: string;
}

export function participantContext(invitation: Pick<InvitationDoc, '_id' | 'acoId'>): ParticipantContext {
  const invitationId = idString(invitation._id);
  const acoId = idString(invitation.acoId);
  return { ...systemContext(`participant link: invitation ${invitationId} (aco ${acoId})`), invitationId, acoId };
}

// --- lookup ------------------------------------------------------------------
//
// A link opens the customer's invitations of the cycle: one per survey type
// it was sampled for (invitations.group). Each keeps its own state and
// assessment; the code and the session cover them all.

/** Unknown, malformed and never-sent tokens all read the same: 404. */
async function requireGroup(token: string): Promise<InvitationDoc[]> {
  const group = await getGroupByToken(token);
  if (group.length === 0) throw new AppError('NOT_FOUND', 'Invitation not found');
  return group;
}

/** The surveys of the link the participant can still act on. */
function liveMembers(group: readonly InvitationDoc[], now: Date): InvitationDoc[] {
  return group.filter((member) => isLive(member.state) && !isExpired(member, now));
}

/** At least one survey of the link must still be open: not past the window, not revoked, not submitted. */
function requireLive(group: readonly InvitationDoc[], now: Date): InvitationDoc[] {
  const live = liveMembers(group, now);
  if (live.length > 0) return live;
  if (group.every((member) => member.state === 'SUBMITTED')) throw new AppError('PRECONDITION_FAILED', 'This assessment has already been submitted');
  if (group.some((member) => isExpired(member, now))) throw new AppError('LINK_EXPIRED', 'The assessment window has closed');
  throw new AppError('LINK_EXPIRED', 'This invitation is no longer valid');
}

/** What the link says as a whole: the first open survey's state; SUBMITTED once all are; else EXPIRED or REVOKED. */
function groupState(group: readonly InvitationDoc[], now: Date): InvitationState {
  const [live] = liveMembers(group, now);
  if (live) return effectiveState(live, now);
  if (group.every((member) => member.state === 'SUBMITTED')) return 'SUBMITTED';
  if (group.some((member) => effectiveState(member, now) === 'EXPIRED')) return 'EXPIRED';
  return group[0]?.state ?? 'REVOKED';
}

// --- status ------------------------------------------------------------------

/** `GET /public/assess/:token`: the page's facts and the link's surveys; a first visit moves SENT → OPENED. */
export async function participantStatus(token: string, now = new Date()): Promise<ParticipantStatusDto> {
  const group = await Promise.all((await requireGroup(token)).map((member) => markOpened(member, now)));
  const focus = liveMembers(group, now)[0] ?? group[0];
  if (!focus) throw new AppError('NOT_FOUND', 'Invitation not found');
  const cycle = await requireCycle(participantContext(focus), idString(focus.cycleId));
  const operator = await operatorFacts(focus.acoId);
  const state = groupState(group, now);
  const submittedAts = group.flatMap((member) => (member.submittedAt ? [member.submittedAt.getTime()] : []));
  return {
    state,
    cycle: { id: cycle.id, name: cycle.name, tz: cycle.tz, assessmentEnd: cycle.assessment.end.toISOString() },
    operator: { name: operator.name, airport: operator.airport },
    surveyType: focus.surveyType,
    customer: { nameMasked: maskName(focus.customer.name), emailMasked: maskEmail(focus.email), type: focus.customer.type },
    submittedAt: state === 'SUBMITTED' && submittedAts.length > 0 ? new Date(Math.max(...submittedAts)).toISOString() : (focus.submittedAt?.toISOString() ?? null),
    expiresAt: focus.expiresAt.toISOString(),
    surveys: group.map((member) => ({ surveyType: member.surveyType, state: effectiveState(member, now), submittedAt: member.submittedAt?.toISOString() ?? null })),
  };
}

async function markOpened(invitation: InvitationDoc, now: Date): Promise<InvitationDoc> {
  if (invitation.state !== 'SENT' || isExpired(invitation, now)) return invitation;
  const updated = await InvitationModel.findOneAndUpdate(
    { _id: invitation._id, state: 'SENT' },
    { $set: { state: 'OPENED', openedAt: now } },
    { new: true },
  ).lean<InvitationDoc>();
  return updated ?? invitation;
}

// --- one-time code -----------------------------------------------------------

export interface OtpRequestOptions {
  /** The caller's network address, for the per-address budget; omitted in service-level calls. */
  ip?: string | undefined;
  now?: Date | undefined;
}

/**
 * `POST /public/assess/:token/otp`: a six-digit code valid ten minutes, hashed
 * on every open survey of the link (scoped by the customer's group), e-mailed
 * once to the sampled address. Throttled per link (30 s cooldown, three per
 * ten minutes — `canResend`) and per address. Requesting a code counts as
 * opening the link.
 */
export async function requestOtp(token: string, options: OtpRequestOptions = {}): Promise<OtpDto> {
  const now = options.now ?? new Date();
  const live = requireLive(await requireGroup(token), now);
  const lead = live[0];
  if (!lead) throw new AppError('NOT_FOUND', 'Invitation not found');
  if (options.ip !== undefined) {
    const verdict = otpIpLimiter.check(options.ip, now);
    if (!verdict.allowed) {
      throw new AppError('RATE_LIMITED', 'Too many codes requested from this address; try again later', { reason: 'ADDRESS', retryAfterMs: verdict.retryAfterMs });
    }
  }
  const resend = canResend({ ...summariseSends(lead.otp.sentAts, now), now });
  if (!resend.allowed) {
    const message = resend.reason === 'COOLDOWN' ? 'Please wait a moment before requesting another code' : 'Too many codes requested; try again later';
    throw new AppError('RATE_LIMITED', message, { reason: resend.reason, retryAfterMs: resend.retryAfterMs });
  }

  const otp = generateOtp();
  const expiresAt = otpExpiresAt(now);
  const hash = hashOtp(otp, otpScopeOf(lead));
  const windowStart = now.getTime() - OTP_POLICY.resendWindowMs;
  const sentAts = [...lead.otp.sentAts.filter((at) => at.getTime() > windowStart), now];
  const coded: InvitationDoc[] = [];
  for (const member of live) {
    const opened = transition(member.state, 'OPEN');
    if (!opened.ok) {
      if (member === lead) throw new AppError('PRECONDITION_FAILED', opened.reason);
      continue;
    }
    const updated = await InvitationModel.findOneAndUpdate(
      { _id: member._id, state: member.state },
      { $set: { state: opened.state, openedAt: member.openedAt ?? now, 'otp.hash': hash, 'otp.expiresAt': expiresAt, 'otp.attempts': 0, 'otp.sentAts': sentAts } },
      { new: true },
    ).lean<InvitationDoc>();
    if (!updated && member === lead) throw new AppError('CONFLICT', 'The invitation changed; reload and try again');
    if (updated) coded.push(updated);
  }
  if (options.ip !== undefined) otpIpLimiter.record(options.ip, now);

  const first = coded[0] ?? lead;
  const operator = await operatorFacts(first.acoId);
  await send({
    template: 'assessment-otp',
    to: first.email,
    vars: {
      contactName: contactNameOf(first),
      operatorName: operator.name,
      surveyType: surveyTypesLabel(coded.map((member) => member.surveyType)),
      otp,
      expiresInMinutes: OTP_POLICY.ttlMs / 60_000,
    },
    refs: { cycleId: idString(first.cycleId), acoId: idString(first.acoId), customerId: idString(first.customerId), invitationId: idString(first._id) },
  });
  return { sent: true, expiresAt: expiresAt.toISOString(), ...(invitationsConfig().revealOtp ? { devOtp: otp } : {}) };
}

const OTP_BLOCK_MESSAGE: Record<OtpAttemptBlock, string> = {
  NO_OTP: 'Request a code first',
  EXPIRED: 'The code has expired; request a new one',
  LOCKED: 'Too many wrong attempts; request a new code',
};

/** A code e-mailed before codes covered the whole link was scoped by the invitation id. */
function codeMatches(otp: string, holder: InvitationDoc, hash: string): boolean {
  return otpMatches(otp, otpScopeOf(holder), hash) || otpMatches(otp, idString(holder._id), hash);
}

/**
 * `POST /public/assess/:token/verify`: checks the code (five wrong guesses
 * lock it until a new one is requested), moves every open survey of the link
 * to VERIFIED, consumes the code, makes sure each has its assessment and
 * signs the link session `{ inv, asg, invs, asgs, aco }` covering them all.
 * A survey's first verification counts the participant as started.
 */
export async function verifyOtp(token: string, otp: string, now = new Date()): Promise<VerifyDto> {
  const live = requireLive(await requireGroup(token), now);
  const holder = live.find((member) => member.otp.hash !== null) ?? live[0];
  if (!holder) throw new AppError('NOT_FOUND', 'Invitation not found');
  const hash = holder.otp.hash;
  const attempt = evaluateOtpAttempt({ attempts: holder.otp.attempts, expiresAt: holder.otp.expiresAt, now });
  if (!attempt.allowed || hash === null) {
    const reason = attempt.reason ?? 'NO_OTP';
    throw new AppError('OTP_INVALID', OTP_BLOCK_MESSAGE[reason], { reason, attemptsLeft: 0 });
  }
  const sharing = live.filter((member) => member.otp.hash === hash);
  if (!codeMatches(otp, holder, hash)) {
    const outcome = afterFailedAttempt(holder.otp.attempts);
    await InvitationModel.updateMany({ _id: { $in: sharing.map((member) => member._id) }, 'otp.hash': hash }, { $inc: { 'otp.attempts': 1 } });
    throw new AppError('OTP_INVALID', outcome.locked ? OTP_BLOCK_MESSAGE.LOCKED : 'Incorrect code', {
      reason: outcome.locked ? 'LOCKED' : 'MISMATCH',
      attemptsLeft: outcome.attemptsLeft,
    });
  }

  const verify = async (member: InvitationDoc): Promise<InvitationDoc | null> => {
    const opened = transition(member.state, 'OPEN');
    const verified = transition(opened.ok ? opened.state : member.state, 'VERIFY');
    if (!verified.ok) return null;
    return InvitationModel.findOneAndUpdate(
      { _id: member._id, state: member.state, 'otp.hash': hash },
      { $set: { state: verified.state, openedAt: member.openedAt ?? now, verifiedAt: member.verifiedAt ?? now, 'otp.hash': null, 'otp.expiresAt': null, 'otp.attempts': 0 } },
      { new: true },
    ).lean<InvitationDoc>();
  };
  // The holder first: the code is used once.
  const first = await verify(holder);
  if (!first) throw new AppError('OTP_INVALID', 'The code was already used; request a new one', { reason: 'CONSUMED', attemptsLeft: 0 });
  const verified = [first];
  for (const member of sharing) {
    if (member._id.equals(holder._id)) continue;
    const updated = await verify(member);
    if (updated) verified.push(updated);
  }
  verified.sort(bySurveyType);

  const assessmentIds: string[] = [];
  for (const member of verified) {
    assessmentIds.push(await ensureAssessment(member));
    const before = sharing.find((entry) => entry._id.equals(member._id));
    if (before?.verifiedAt === null) await countStarted(member);
  }
  const lead = verified[0] ?? first;
  const invitationId = idString(lead._id);
  const assessmentId = assessmentIds[0] ?? '';
  const sessionToken = await invitationsConfig().links.sign({
    audience: 'participant',
    subject: invitationId,
    claims: { inv: invitationId, asg: assessmentId, invs: verified.map((member) => idString(member._id)), asgs: assessmentIds, aco: idString(lead.acoId) },
    ttlSeconds: SESSION_TTL_SECONDS,
  });
  return { sessionToken, expiresAt: new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString(), assessmentId };
}

/** One invitation ⇒ one assessment: created by assessments on first verification, remembered on the invitation. */
async function ensureAssessment(invitation: InvitationDoc): Promise<string> {
  if (invitation.assessmentId) return idString(invitation.assessmentId);
  const assessmentId = await getOrCreateAssessment(invitation);
  await InvitationModel.updateOne({ _id: invitation._id, assessmentId: null }, { $set: { assessmentId } });
  return assessmentId;
}

/** `cycle_participants.stats.started` is derived data: a missing participant is logged, never a failed verification. */
async function countStarted(invitation: InvitationDoc): Promise<void> {
  try {
    await bumpStarted(idString(invitation.cycleId), idString(invitation.acoId));
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') {
      logger.warn({ invitationId: idString(invitation._id), err: error }, 'Participant stats not updated: participant not found');
      return;
    }
    throw error;
  }
}

// --- with the link session ---------------------------------------------------

export interface LinkedInvitation {
  invitation: InvitationDoc;
  assessmentId: string;
  ctx: ParticipantContext;
}

/** A list claim (`invs`, `asgs`), or the single claim a session signed before links covered both surveys carries (`inv`, `asg`). */
function claimList(link: LinkSession, many: string, one: string): string[] {
  const list = link.claims[many];
  if (Array.isArray(list)) return list.filter((entry): entry is string => typeof entry === 'string');
  const single = link.claims[one];
  return typeof single === 'string' ? [single] : [];
}

/**
 * The survey of the link the request is about (`surveyType`; the first open
 * one when the link has one survey or none is named). The session must cover
 * that invitation and the assessment it owns; the invitation must be verified
 * (or submitted: the answers stay readable) and inside the window. A session
 * from before a resend no longer matches a SENT invitation.
 */
export async function requireLinkedInvitation(token: string, link: LinkSession, surveyType?: SurveyType, now = new Date()): Promise<LinkedInvitation> {
  const group = await requireGroup(token);
  const invitation = surveyType ? group.find((member) => member.surveyType === surveyType) : (liveMembers(group, now)[0] ?? group[0]);
  if (!invitation) throw new AppError('NOT_FOUND', 'Invitation not found');
  const invitationId = idString(invitation._id);
  if (!claimList(link, 'invs', 'inv').includes(invitationId)) throw new AppError('NOT_FOUND', 'Invitation not found');
  if (isExpired(invitation, now)) throw new AppError('LINK_EXPIRED', 'The assessment window has closed');
  if (invitation.state === 'REVOKED') throw new AppError('LINK_EXPIRED', 'This invitation is no longer valid');
  if (invitation.state !== 'VERIFIED' && invitation.state !== 'SUBMITTED') {
    throw new AppError('UNAUTHENTICATED', 'Verify the one-time code first');
  }
  const assessmentId = invitation.assessmentId ? idString(invitation.assessmentId) : null;
  if (assessmentId === null || !claimList(link, 'asgs', 'asg').includes(assessmentId)) {
    throw new AppError('UNAUTHENTICATED', 'This session does not match the invitation; verify the code again');
  }
  return { invitation, assessmentId, ctx: participantContext(invitation) };
}

export async function participantForm(token: string, link: LinkSession, surveyType?: SurveyType): Promise<AssessmentFormDto> {
  const { assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  return assessmentForm(assessmentId);
}

export async function participantDraft(token: string, link: LinkSession, surveyType?: SurveyType): Promise<DraftDto> {
  const { assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  return assessmentDraft(assessmentId);
}

export async function participantPatchAnswers(token: string, link: LinkSession, input: AnswersInput, surveyType?: SurveyType): Promise<PatchAnswersResult> {
  const { assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  return patchAssessmentAnswers(assessmentId, input.answers);
}

export async function participantPatchSectionRemarks(token: string, link: LinkSession, input: RemarksInput, surveyType?: SurveyType): Promise<PatchSectionRemarksResult> {
  const { assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  return patchAssessmentRemarks(assessmentId, input.sectionRemarks);
}

export async function participantReadiness(token: string, link: LinkSession, surveyType?: SurveyType): Promise<ReadinessDto> {
  const { assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  return assessmentReadiness(assessmentId);
}

/**
 * `POST …/submit`: assessments locks the answers and emits
 * `assessment.submitted`; this module's listener turns the invitation
 * SUBMITTED and sends the thank-you inside that same transaction.
 */
export async function participantSubmit(token: string, link: LinkSession, input: SubmitInput = {}, surveyType?: SurveyType): Promise<SubmitDto> {
  const { invitation, assessmentId } = await requireLinkedInvitation(token, link, surveyType);
  if (invitation.state === 'SUBMITTED') throw new AppError('PRECONDITION_FAILED', 'This assessment has already been submitted');
  const assessment = await submitAssessment(link, assessmentId, { anonymous: input.anonymous === true });
  const after = await InvitationModel.findById(invitation._id).lean<InvitationDoc>();
  return { state: after?.state ?? 'SUBMITTED', submittedAt: after?.submittedAt?.toISOString() ?? null, assessment };
}
