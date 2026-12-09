// One link per customer and cycle (ARCHITECTURE §6 "public participant flow"):
// a customer sampled for both survey types of a cycle holds two invitations,
// one per survey type, each with its own state, assessment and counts. They
// share one link, one one-time code and one e-mail: every token change is made
// on the whole group, and the public pages list the group's surveys.
import type { ClientSession, FilterQuery } from 'mongoose';

import type { SurveyType } from '../../core/events.js';
import { idString } from '../../core/ids.js';

import { generateToken, hashToken, isWellFormedToken } from './domain/token.js';
import { surveyTypeLabel } from './invitations.mail.js';
import { InvitationModel, type InvitationDoc } from './invitations.model.js';

const SURVEY_ORDER: Record<SurveyType, number> = { DOMESTIC: 0, INTERNATIONAL: 1 };

/** Domestic first, then international. */
export function bySurveyType<T extends Pick<InvitationDoc, 'surveyType'>>(a: T, b: T): number {
  return SURVEY_ORDER[a.surveyType] - SURVEY_ORDER[b.surveyType];
}

/** The customer's invitations in the cycle with the operator, revoked ones aside. */
export function groupFilter(invitation: Pick<InvitationDoc, 'cycleId' | 'acoId' | 'customerId'>): FilterQuery<InvitationDoc> {
  return { cycleId: invitation.cycleId, acoId: invitation.acoId, customerId: invitation.customerId, state: { $ne: 'REVOKED' } };
}

/** The invitation and its siblings (not revoked), domestic first. */
export async function siblingsOf(invitation: Pick<InvitationDoc, 'cycleId' | 'acoId' | 'customerId'>, session?: ClientSession): Promise<InvitationDoc[]> {
  const docs = await InvitationModel.find(groupFilter(invitation))
    .session(session ?? null)
    .lean<InvitationDoc[]>();
  return docs.sort(bySurveyType);
}

/**
 * The invitations a link opens, domestic first: those whose current or
 * earlier link it is. Revoked ones only when nothing else is left, so a link
 * whose surveys were all revoked still says so. Empty when unknown.
 */
export async function getGroupByToken(token: string): Promise<InvitationDoc[]> {
  if (!isWellFormedToken(token)) return [];
  const hash = hashToken(token);
  const docs = (await InvitationModel.find({ $or: [{ tokenHash: hash }, { previousTokenHashes: hash }] }).lean<InvitationDoc[]>()).sort(bySurveyType);
  const active = docs.filter((doc) => doc.state !== 'REVOKED');
  return active.length > 0 ? active : docs;
}

/** "Domestic", "International" or "Domestic and International". */
export function surveyTypesLabel(types: readonly SurveyType[]): string {
  const unique = [...new Set(types)].sort((a, b) => SURVEY_ORDER[a] - SURVEY_ORDER[b]);
  return unique.map(surveyTypeLabel).join(' and ');
}

/** The one-time code is scoped by the customer's group, so a code in flight survives a token rotation and opens every survey of the link. */
export function otpScopeOf(invitation: Pick<InvitationDoc, 'cycleId' | 'acoId' | 'customerId'>): string {
  return `${idString(invitation.cycleId)}:${idString(invitation.acoId)}:${idString(invitation.customerId)}`;
}

/**
 * A new link for the whole group. `keepEarlier`: the earlier links keep
 * working (a reminder, or a survey sent after its sibling); otherwise they
 * die (a resend). Every update is conditional on the token it replaces, so a
 * concurrent rotation is never overwritten. Returns the raw token, which
 * travels only in the e-mail.
 */
export async function rotateGroupToken(group: readonly InvitationDoc[], keepEarlier: boolean): Promise<{ token: string; hash: string }> {
  const token = generateToken();
  const hash = hashToken(token);
  for (const member of group) {
    const previous = keepEarlier ? [...member.previousTokenHashes, ...(member.tokenHash ? [member.tokenHash] : [])] : [];
    await InvitationModel.updateOne({ _id: member._id, tokenHash: member.tokenHash }, { $set: { tokenHash: hash, previousTokenHashes: previous } });
  }
  return { token, hash };
}
