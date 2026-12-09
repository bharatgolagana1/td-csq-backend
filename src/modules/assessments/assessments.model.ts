import { model, Schema, type Types } from 'mongoose';

import type { SurveyType } from '../../core/events.js';

export const ASSESSMENT_KINDS = ['CUSTOMER', 'SELF'] as const;
export type AssessmentKind = (typeof ASSESSMENT_KINDS)[number];

export const ASSESSMENT_STATUSES = ['DRAFT', 'SUBMITTED'] as const;
export type AssessmentStatus = (typeof ASSESSMENT_STATUSES)[number];

export const CUSTOMER_TYPES = ['FF', 'CB'] as const;
export type CustomerType = (typeof CUSTOMER_TYPES)[number];

export const SURVEY_TYPES = ['DOMESTIC', 'INTERNATIONAL'] as const satisfies readonly SurveyType[];

/** Rating scale: Poor = 1, Fair = 2, Good = 3, Very Good = 4, Excellent = 5. */
export const RATINGS = [1, 2, 3, 4, 5] as const;
export type Rating = (typeof RATINGS)[number];

/** The cycle's answer mode, copied onto the assessment when it is created: SINGLE or one answer per question and direction. */
export const ANSWER_MODES = ['SINGLE', 'IMPORT_EXPORT'] as const;
export type AnswerMode = (typeof ANSWER_MODES)[number];

/** Which cargo an IMPORT_EXPORT answer is about; a SINGLE answer has none. */
export const ANSWER_DIRECTIONS = ['IMPORT', 'EXPORT'] as const;
export type AnswerDirection = (typeof ANSWER_DIRECTIONS)[number];

/**
 * One answer. `questionId` is the survey question's id as a string so the
 * assessment never depends on how the surveys module keys its questions.
 * Answered = a rating or NA; a stored answer with neither cannot exist (the
 * validation refuses it), so `answeredCount` is simply `answers.length`
 * restricted to questions that are still on the form. An IMPORT_EXPORT
 * assessment holds one answer per question and direction.
 */
export interface StoredAnswer {
  questionId: string;
  /** Null (or absent on older documents) on a SINGLE assessment. */
  direction?: AnswerDirection | null;
  rating: Rating | null;
  na: boolean;
  /** Shared question comment mirrored on each directional answer; null when absent or cleared. */
  comment: string | null;
  followUp: string[];
}

/**
 * The remark on one section (form category): free text about the section as
 * a whole, saved apart from the answers. At most one per category whatever
 * the answer mode; a cleared remark is removed, never stored empty.
 */
export interface StoredSectionRemark {
  categoryId: string;
  remark: string;
}

export interface AssessmentDoc {
  _id: Types.ObjectId;
  /**
   * The cycle a CUSTOMER assessment belongs to. A SELF assessment is not tied
   * to a cycle (null): operators submit one whenever they like, and each cycle
   * uses the latest submitted before its assessment window closed. SELF
   * assessments made before that rule carry the cycle they were opened in.
   */
  cycleId: Types.ObjectId | null;
  acoId: Types.ObjectId;
  airportId: Types.ObjectId;
  /** The survey version pinned by the cycle for `surveyType`; immutable once published. */
  surveyId: string;
  surveyType: SurveyType;
  kind: AssessmentKind;
  /** The cycle's mode when the assessment was created; absent on older documents, which are SINGLE. */
  answerMode?: AnswerMode;
  customerId: Types.ObjectId | null;
  customerType: CustomerType | null;
  invitationId: Types.ObjectId | null;
  /** The signed-in user who opened a SELF assessment. */
  userId: Types.ObjectId | null;
  status: AssessmentStatus;
  answers: StoredAnswer[];
  /** Absent on documents written before section remarks existed. */
  sectionRemarks?: StoredSectionRemark[];
  /** Original directional notes retained by the shared-comment migration. Never exposed as current comments. */
  legacyDirectionalComments?: { questionId: string; direction?: AnswerDirection | null; comment: string | null }[];
  sharedCommentsVersion?: number;
  answeredCount: number;
  questionCount: number;
  startedAt: Date;
  lastSavedAt: Date | null;
  submittedAt: Date | null;
  /**
   * A customer who chose "Submit anonymously": operators and airports never see who
   * answered, whatever `settings.revealAssessorIdentity` says; platform staff
   * still do. Always false on a SELF assessment. Absent on older documents.
   */
  anonymous?: boolean;
  /**
   * `${acoId}:${surveyType}` on the operator's one SELF draft in progress per
   * survey type (unique), removed on submit. Absent everywhere else.
   */
  openSelfKey?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const answerSchema = new Schema<StoredAnswer>(
  {
    questionId: { type: String, required: true },
    direction: { type: String, enum: [...ANSWER_DIRECTIONS, null], default: null },
    rating: { type: Number, enum: [...RATINGS, null], default: null },
    na: { type: Boolean, required: true, default: false },
    comment: { type: String, trim: true, maxlength: 2000, default: null },
    followUp: { type: [String], required: true, default: () => [] },
  },
  { _id: false },
);

const sectionRemarkSchema = new Schema<StoredSectionRemark>(
  {
    categoryId: { type: String, required: true },
    remark: { type: String, required: true },
  },
  { _id: false },
);

const schema = new Schema<AssessmentDoc>(
  {
    cycleId: { type: Schema.Types.ObjectId, ref: 'Cycle', default: null },
    acoId: { type: Schema.Types.ObjectId, ref: 'Organisation', required: true },
    airportId: { type: Schema.Types.ObjectId, ref: 'Airport', required: true },
    surveyId: { type: String, required: true },
    surveyType: { type: String, enum: SURVEY_TYPES, required: true },
    kind: { type: String, enum: ASSESSMENT_KINDS, required: true },
    answerMode: { type: String, enum: ANSWER_MODES, required: true, default: 'SINGLE' },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerType: { type: String, enum: [...CUSTOMER_TYPES, null], default: null },
    invitationId: { type: Schema.Types.ObjectId, ref: 'Invitation', default: null },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    status: { type: String, enum: ASSESSMENT_STATUSES, required: true, default: 'DRAFT' },
    answers: { type: [answerSchema], required: true, default: () => [] },
    sectionRemarks: { type: [sectionRemarkSchema], required: true, default: () => [] },
    legacyDirectionalComments: { type: [new Schema({ questionId: String, direction: String, comment: String }, { _id: false })], default: undefined },
    sharedCommentsVersion: { type: Number },
    answeredCount: { type: Number, required: true, default: 0 },
    questionCount: { type: Number, required: true, default: 0 },
    startedAt: { type: Date, required: true },
    lastSavedAt: { type: Date, default: null },
    submittedAt: { type: Date, default: null },
    anonymous: { type: Boolean, default: false },
    openSelfKey: { type: String, default: undefined },
  },
  { timestamps: true, collection: 'assessments' },
);

schema.index({ cycleId: 1, acoId: 1, kind: 1 });
schema.index({ airportId: 1, cycleId: 1 });
// One assessment per invitation (null = SELF, which the partial filter leaves out).
schema.index({ invitationId: 1 }, { unique: true, partialFilterExpression: { invitationId: { $type: 'objectId' } } });
// One SELF draft in progress per operator and survey type; any number submitted.
schema.index({ openSelfKey: 1 }, { unique: true, partialFilterExpression: { openSelfKey: { $type: 'string' } } });
// The self-assessment a cycle uses: the operator's latest submitted one of the type.
schema.index({ acoId: 1, surveyType: 1, kind: 1, status: 1, submittedAt: -1 });

/** The unique index of the one-SELF-per-cycle rule, dropped at boot (`migrateSelfAssessmentIndex`). */
export const LEGACY_SELF_INDEX_KEY = ['cycleId', 'acoId', 'surveyType', 'kind'] as const;

export const AssessmentModel = model<AssessmentDoc>('Assessment', schema);
