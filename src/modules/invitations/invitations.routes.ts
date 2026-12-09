import { z } from 'zod';

import { assertTask } from '../../core/auth/rbac.js';
import { route } from '../../core/http.js';
import { assessmentFormResponse, draftResponse, patchAnswersResponse, patchSectionRemarksResponse, readinessResponse } from '../assessments/assessments.schemas.js';

import {
  answersBody,
  invitationListQuery,
  invitationParams,
  invitationResponse,
  linkQuery,
  otpResponse,
  participantStatusResponse,
  remarksBody,
  submitBody,
  submitResponse,
  tokenParams,
  verifyBody,
  verifyResponse,
} from './invitations.schemas.js';
import { listInvitations, resendInvitation, revokeInvitation } from './invitations.service.js';
import {
  participantDraft,
  participantForm,
  participantPatchAnswers,
  participantPatchSectionRemarks,
  participantReadiness,
  participantStatus,
  participantSubmit,
  requestOtp,
  verifyOtp,
} from './participant.service.js';

/**
 * ARCHITECTURE §6 guards these routes with `cycles.view`, `notifications.send`
 * and `sampling.manage`, tasks other modules declare; the registry only admits a
 * task policy for the module's own tasks, so the routes take a session and
 * assert the task in the handler (same check, same 403).
 */
const PARTICIPANT = { kind: 'link', audience: 'participant' } as const;

export const invitationsRoutes = [
  // --- signed-in ---------------------------------------------------------------
  route({
    method: 'get',
    path: '/invitations',
    policy: { kind: 'session' },
    summary: 'List invitations in scope with masked identity (task cycles.view; filters cycleId, acoId, state, surveyType)',
    query: invitationListQuery,
    response: z.array(invitationResponse),
    handler: ({ ctx, query }) => {
      assertTask(ctx, 'cycles.view');
      return listInvitations(ctx, query);
    },
  }),
  route({
    method: 'post',
    path: '/invitations/:id/resend',
    policy: { kind: 'session' },
    summary: 'New token, state SENT, invitation e-mail again; the old link dies (task notifications.send; audited)',
    params: invitationParams,
    response: invitationResponse,
    handler: ({ ctx, params }) => {
      assertTask(ctx, 'notifications.send');
      return resendInvitation(ctx, params.id);
    },
  }),
  route({
    method: 'post',
    path: '/invitations/:id/revoke',
    policy: { kind: 'session' },
    summary: 'The link stops working; terminal (task sampling.manage; audited)',
    params: invitationParams,
    response: invitationResponse,
    handler: ({ ctx, params }) => {
      assertTask(ctx, 'sampling.manage');
      return revokeInvitation(ctx, params.id);
    },
  }),

  // --- public participant flow --------------------------------------------------
  route({
    method: 'get',
    path: '/public/assess/:token',
    policy: { kind: 'public' },
    summary: 'The invitations behind a link (one per survey type the customer was sampled for): state (EXPIRED once past the window), cycle, operator, masked participant, `surveys`; SENT → OPENED',
    params: tokenParams,
    response: participantStatusResponse,
    handler: ({ params }) => participantStatus(params.token),
  }),
  route({
    method: 'post',
    path: '/public/assess/:token/otp',
    policy: { kind: 'public' },
    summary: 'E-mail a six-digit code (10 min); 30 s cooldown, 3 per 10 min per link, budget per address; devOtp when DEMO_REVEAL_OTP',
    params: tokenParams,
    response: otpResponse,
    handler: ({ params, req }) => requestOtp(params.token, { ip: req.ip }),
  }),
  route({
    method: 'post',
    path: '/public/assess/:token/verify',
    policy: { kind: 'public' },
    summary: 'Check the code (5 attempts) → every open survey of the link VERIFIED and a 12 h link session { inv, asg, invs, asgs, aco }',
    params: tokenParams,
    body: verifyBody,
    response: verifyResponse,
    handler: ({ params, body }) => verifyOtp(params.token, body.otp),
  }),
  route({
    method: 'get',
    path: '/public/assess/:token/form',
    policy: PARTICIPANT,
    summary: 'The survey form for the participant’s stakeholder type plus progress',
    params: tokenParams,
    response: assessmentFormResponse,
    query: linkQuery,
    handler: ({ params, link, query }) => participantForm(params.token, link, query.surveyType),
  }),
  route({
    method: 'get',
    path: '/public/assess/:token/draft',
    policy: PARTICIPANT,
    summary: 'The answers and section remarks saved so far',
    params: tokenParams,
    response: draftResponse,
    query: linkQuery,
    handler: ({ params, link, query }) => participantDraft(params.token, link, query.surveyType),
  }),
  route({
    method: 'patch',
    path: '/public/assess/:token/answers',
    policy: PARTICIPANT,
    summary: 'Autosave: merge answers by question; returns progress; 412 once submitted',
    params: tokenParams,
    body: answersBody,
    response: patchAnswersResponse,
    query: linkQuery,
    handler: ({ params, link, body, query }) => participantPatchAnswers(params.token, link, body, query.surveyType),
  }),
  route({
    method: 'patch',
    path: '/public/assess/:token/remarks',
    policy: PARTICIPANT,
    summary: 'Autosave section remarks: merge by category (an empty remark clears it); 412 once submitted',
    params: tokenParams,
    body: remarksBody,
    response: patchSectionRemarksResponse,
    query: linkQuery,
    handler: ({ params, link, body, query }) => participantPatchSectionRemarks(params.token, link, body, query.surveyType),
  }),
  route({
    method: 'get',
    path: '/public/assess/:token/readiness',
    policy: PARTICIPANT,
    summary: 'What is still missing before the assessment can be submitted: answers and section remarks',
    params: tokenParams,
    response: readinessResponse,
    query: linkQuery,
    handler: ({ params, link, query }) => participantReadiness(params.token, link, query.surveyType),
  }),
  route({
    method: 'post',
    path: '/public/assess/:token/submit',
    policy: PARTICIPANT,
    summary: 'Lock the assessment: invitation SUBMITTED, participant stats, thank-you e-mail; `anonymous` hides who answered from operators and airports',
    params: tokenParams,
    body: submitBody,
    response: submitResponse,
    query: linkQuery,
    handler: ({ params, link, body, query }) => participantSubmit(params.token, link, body, query.surveyType),
  }),
];
