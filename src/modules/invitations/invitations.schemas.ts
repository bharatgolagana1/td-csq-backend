import { z } from 'zod';

import { idSchema } from '../../core/ids.js';
import { listQuerySchema } from '../../core/pagination.js';
import { assessmentResponse, patchAnswersBody, patchSectionRemarksBody } from '../assessments/assessments.schemas.js';
import { SURVEY_TYPES } from '../cycles/domain/types.js';

import { INVITATION_STATES } from './domain/states.js';
import { OTP_DIGITS } from './domain/token.js';
import { CUSTOMER_TYPES } from './invitations.model.js';

const isoString = z.string();

// --- signed-in ---------------------------------------------------------------

export const invitationParams = z.object({ id: idSchema });

export const invitationListQuery = listQuerySchema.extend({
  cycleId: idSchema.optional(),
  acoId: idSchema.optional(),
  state: z.enum(INVITATION_STATES).optional(),
  surveyType: z.enum(SURVEY_TYPES).optional(),
});
export type InvitationListQuery = z.infer<typeof invitationListQuery>;

/** The operator-facing view: the participant's identity stays masked. */
export const invitationResponse = z.object({
  id: z.string(),
  cycleId: z.string(),
  acoId: z.string(),
  airportId: z.string().nullable(),
  customerId: z.string(),
  assessmentId: z.string().nullable(),
  surveyType: z.enum(SURVEY_TYPES),
  state: z.enum(INVITATION_STATES),
  emailMasked: z.string(),
  customer: z.object({ nameMasked: z.string(), type: z.enum(CUSTOMER_TYPES) }),
  sentAt: isoString.nullable(),
  openedAt: isoString.nullable(),
  verifiedAt: isoString.nullable(),
  submittedAt: isoString.nullable(),
  revokedAt: isoString.nullable(),
  expiresAt: isoString,
  remindersSent: z.number(),
  lastReminderAt: isoString.nullable(),
  createdAt: isoString,
  updatedAt: isoString,
});
export type InvitationDto = z.infer<typeof invitationResponse>;

// --- public participant flow -------------------------------------------------

/** Tokens are 43 base64url characters; anything else is simply "unknown" (404). */
export const tokenParams = z.object({ token: z.string().min(1).max(200) });

/** Which survey of the link a request is about; the link's first open survey when omitted. */
export const linkQuery = z.object({ surveyType: z.enum(SURVEY_TYPES).optional() }).strict();

export const participantStatusResponse = z.object({
  state: z.enum(INVITATION_STATES),
  /** `tz` is the cycle's zone, so the page can show `assessmentEnd` the way the operator reads it. */
  cycle: z.object({ id: z.string(), name: z.string(), tz: z.string(), assessmentEnd: isoString }),
  operator: z.object({
    name: z.string(),
    airport: z.object({ iata: z.string(), name: z.string() }).nullable(),
  }),
  surveyType: z.enum(SURVEY_TYPES),
  /** `type` (FF | CB) is the stakeholder type the form will be filtered for. */
  customer: z.object({ nameMasked: z.string(), emailMasked: z.string(), type: z.enum(CUSTOMER_TYPES) }),
  submittedAt: isoString.nullable(),
  expiresAt: isoString,
  /**
   * Every survey the link opens, domestic first: a customer sampled for both
   * survey types of the cycle has one link for both. `state` and `surveyType`
   * above describe the first one still open.
   */
  surveys: z.array(z.object({ surveyType: z.enum(SURVEY_TYPES), state: z.enum(INVITATION_STATES), submittedAt: isoString.nullable() })),
});
export type ParticipantStatusDto = z.infer<typeof participantStatusResponse>;

export const otpResponse = z.object({
  sent: z.literal(true),
  expiresAt: isoString,
  /** Only when DEMO_REVEAL_OTP=true. */
  devOtp: z.string().optional(),
});
export type OtpDto = z.infer<typeof otpResponse>;

export const verifyBody = z
  .object({ otp: z.string().trim().regex(new RegExp(`^\\d{${OTP_DIGITS}}$`), `must be ${OTP_DIGITS} digits`) })
  .strict();

export const verifyResponse = z.object({
  sessionToken: z.string(),
  expiresAt: isoString,
  assessmentId: z.string(),
});
export type VerifyDto = z.infer<typeof verifyResponse>;

/** `PATCH …/answers`: the same batch assessments accepts (that module applies the form rules). */
export const answersBody = patchAnswersBody;
export type AnswersInput = z.infer<typeof answersBody>;

/** `PATCH …/remarks`: the same batch assessments accepts (that module checks the sections against the form). */
export const remarksBody = patchSectionRemarksBody;
export type RemarksInput = z.infer<typeof remarksBody>;

/** `POST …/submit`: the invitation after the submission plus the locked assessment. */
/** `POST …/submit`: the customer may ask that operators and airports never see who answered. */
export const submitBody = z.object({ anonymous: z.boolean().optional() }).strict();
export type SubmitInput = z.infer<typeof submitBody>;

export const submitResponse = z.object({
  state: z.enum(INVITATION_STATES),
  submittedAt: isoString.nullable(),
  assessment: assessmentResponse,
});
export type SubmitDto = z.infer<typeof submitResponse>;
