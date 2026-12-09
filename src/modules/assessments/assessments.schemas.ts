import { z } from 'zod';

import { idSchema } from '../../core/ids.js';
import { listQuerySchema } from '../../core/pagination.js';

import { COMMENT_MODES, SURVEY_STATUSES } from './assessments.form.js';
import { ANSWER_DIRECTIONS, ANSWER_MODES, ASSESSMENT_KINDS, ASSESSMENT_STATUSES, CUSTOMER_TYPES, SURVEY_TYPES } from './assessments.model.js';

export const ratingSchema = z.number().int().min(1).max(5);

export const progressResponse = z.object({
  answered: z.number(),
  total: z.number(),
  pct: z.number(),
});
export type ProgressDto = z.infer<typeof progressResponse>;

export const answerResponse = z.object({
  questionId: z.string(),
  /** Present on an IMPORT_EXPORT assessment only. */
  direction: z.enum(ANSWER_DIRECTIONS).optional(),
  rating: ratingSchema.nullable(),
  na: z.boolean(),
  comment: z.string().nullable(),
  followUp: z.array(z.string()),
});
export type AnswerDto = z.infer<typeof answerResponse>;

/** One section's remark: free text about a form category as a whole (one per category, whatever the answer mode). */
export const sectionRemarkResponse = z.object({
  categoryId: z.string(),
  remark: z.string(),
});
export type SectionRemarkDto = z.infer<typeof sectionRemarkResponse>;

/** What every path returns about an assessment (no answers, no identity). */
export const assessmentResponse = z.object({
  id: z.string(),
  /** Null on a self-assessment, which belongs to no cycle (one opened before that rule names its cycle). */
  cycleId: z.string().nullable(),
  acoId: z.string(),
  airportId: z.string(),
  surveyId: z.string(),
  surveyType: z.enum(SURVEY_TYPES),
  kind: z.enum(ASSESSMENT_KINDS),
  /** The cycle's mode at creation: IMPORT_EXPORT answers every question once per direction. */
  answerMode: z.enum(ANSWER_MODES),
  customerType: z.enum(CUSTOMER_TYPES).nullable(),
  invitationId: z.string().nullable(),
  userId: z.string().nullable(),
  status: z.enum(ASSESSMENT_STATUSES),
  progress: progressResponse,
  startedAt: z.string(),
  lastSavedAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
});
export type AssessmentDto = z.infer<typeof assessmentResponse>;

// --- form and draft ---------------------------------------------------------
// The surveys module's stakeholder form, served unchanged (its `formResponse`),
// wrapped with the assessment and its progress.

export const formQuestionResponse = z.object({
  id: z.string(),
  categoryId: z.string(),
  subcategoryId: z.string().nullable(),
  code: z.string(),
  text: z.string(),
  help: z.string().nullable(),
  order: z.number(),
  weightPct: z.number().nullable(),
  mandatory: z.boolean(),
  commentMode: z.enum(COMMENT_MODES).describe('Legacy metadata; comments are optional on every question regardless of this value.'),
  followUp: z.object({ prompt: z.string(), options: z.array(z.string()) }).nullable(),
});

export const formSubcategoryResponse = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  order: z.number(),
  questions: z.array(formQuestionResponse),
});

export const formCategoryResponse = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  order: z.number(),
  weightPct: z.number().nullable(),
  /** Questions directly under the category (no subcategory). */
  questions: z.array(formQuestionResponse),
  subcategories: z.array(formSubcategoryResponse),
});

export const formSurveyResponse = z.object({
  id: z.string(),
  code: z.enum(SURVEY_TYPES),
  name: z.string(),
  version: z.number(),
  status: z.enum(SURVEY_STATUSES),
});

export const scaleStepResponse = z.object({ value: z.number(), label: z.string() });

/** `GET …/form`: the survey form for the assessment's stakeholder type (every active question for SELF) plus progress. */
export const assessmentFormResponse = z.object({
  assessment: assessmentResponse,
  survey: formSurveyResponse,
  /** The stakeholder type the questions were filtered for; null on a self-assessment. */
  stakeholderType: z.enum(CUSTOMER_TYPES).nullable(),
  /** The rating scale every question uses; NA is always offered alongside. */
  scale: z.array(scaleStepResponse),
  /** Active questions on this form — the denominator of the progress figure. */
  questionCount: z.number(),
  categories: z.array(formCategoryResponse),
  progress: progressResponse,
});
export type AssessmentFormDto = z.infer<typeof assessmentFormResponse>;

/** `GET …/draft`: the answers and section remarks saved so far. */
export const draftResponse = z.object({
  id: z.string(),
  status: z.enum(ASSESSMENT_STATUSES),
  answers: z.array(answerResponse),
  sectionRemarks: z.array(sectionRemarkResponse),
  progress: progressResponse,
  lastSavedAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
});
export type DraftDto = z.infer<typeof draftResponse>;

export const answerInputSchema = z
  .object({
    questionId: z.string().trim().min(1).max(64),
    /** Required on an IMPORT_EXPORT assessment, refused on a SINGLE one. */
    direction: z.enum(ANSWER_DIRECTIONS).optional(),
    rating: ratingSchema.nullable().optional(),
    na: z.boolean().optional(),
    /** Optional on every question in both answer modes, regardless of legacy commentMode. */
    comment: z.string().trim().max(2000).nullable().optional().describe('Optional question comment, trimmed, maximum 2000 characters. Null or blank clears a saved comment. Shared per question in IMPORT_EXPORT mode and returned on both answers. Omission preserves the saved comment. Conflicting explicit comments for a question in one batch are rejected.'),
    followUp: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  })
  .strict();

/** `PATCH …/answers` body: replaces rating/follow-ups by question and direction; explicit comments update the shared question value. */
export const patchAnswersBody = z.object({ answers: z.array(answerInputSchema).max(500) }).strict();
export type PatchAnswersInput = z.infer<typeof patchAnswersBody>;

export const patchAnswersResponse = progressResponse.extend({ lastSavedAt: z.string().nullable() });
export type PatchAnswersResult = z.infer<typeof patchAnswersResponse>;

/** One entry of `PATCH …/remarks`; an empty remark (after trimming) clears the section's. */
export const sectionRemarkInputSchema = z
  .object({
    categoryId: z.string().trim().min(1).max(64),
    remark: z.string().trim().max(2000),
  })
  .strict();
export type SectionRemarkInput = z.infer<typeof sectionRemarkInputSchema>;

/** `PATCH …/remarks` body: a merge by section; each entry replaces (or, empty, clears) its category's remark. */
export const patchSectionRemarksBody = z.object({ sectionRemarks: z.array(sectionRemarkInputSchema).max(100) }).strict();
export type PatchSectionRemarksInput = z.infer<typeof patchSectionRemarksBody>;

/** Every remark saved after the merge. */
export const patchSectionRemarksResponse = z.object({ sectionRemarks: z.array(sectionRemarkResponse), lastSavedAt: z.string() });
export type PatchSectionRemarksResult = z.infer<typeof patchSectionRemarksResponse>;

export const readinessResponse = z.object({
  answered: z.number(),
  total: z.number(),
  missing: z.array(z.string()),
  /** Form categories still without a remark, in form order; submit waits for them too. */
  missingSectionRemarks: z.array(z.string()),
  /** Every slot answered and every section remarked. */
  complete: z.boolean(),
});
export type ReadinessDto = z.infer<typeof readinessResponse>;

// --- self assessment --------------------------------------------------------

export const selfParams = z.object({ surveyType: z.enum(SURVEY_TYPES) });
export type SelfParams = z.infer<typeof selfParams>;

/** The self-assessment in progress: the form, the saved answers and section remarks in one payload. */
export const selfAssessmentResponse = assessmentFormResponse.extend({ answers: z.array(answerResponse), sectionRemarks: z.array(sectionRemarkResponse) });
export type SelfAssessmentDto = z.infer<typeof selfAssessmentResponse>;

/** `GET /assessments/self`: the survey types the operator self-assesses (its operations). */
export const selfTypesResponse = z.object({ surveyTypes: z.array(z.enum(SURVEY_TYPES)) });
export type SelfTypesDto = z.infer<typeof selfTypesResponse>;

/** `GET /assessments/self/:surveyType`: the draft in progress, if any, and the latest submitted self-assessment. */
export const selfOverviewResponse = z.object({
  surveyType: z.enum(SURVEY_TYPES),
  /** The answer mode a new one would take (the operator's latest cycle's): a cycle only uses a self-assessment answered its way. */
  answerMode: z.enum(ANSWER_MODES),
  draft: selfAssessmentResponse.nullable(),
  /** Each cycle uses the latest submitted before its assessment window closes, in the cycle's answer mode. */
  lastSubmitted: z.object({ id: z.string(), submittedAt: z.string(), answerMode: z.enum(ANSWER_MODES) }).nullable(),
});
export type SelfOverviewDto = z.infer<typeof selfOverviewResponse>;

// --- signed-in history ------------------------------------------------------

const cycleSummary = z.object({ id: z.string(), code: z.string(), name: z.string() });
const operatorSummary = z.object({ id: z.string(), code: z.string(), name: z.string() });

/** Who answered; a customer only with `assessments.details` and a platform role or `settings.revealAssessorIdentity` (SELF rows are never masked). */
const assessorResponse = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
  revealed: z.boolean(),
});

export const historyRowResponse = z.object({
  id: z.string(),
  /** Null on a self-assessment, which belongs to no cycle. */
  cycle: cycleSummary.nullable(),
  operator: operatorSummary,
  kind: z.enum(ASSESSMENT_KINDS),
  surveyType: z.enum(SURVEY_TYPES),
  /** IMPORT_EXPORT answers every question once per direction and is scored by `importScore` / `exportScore`. */
  answerMode: z.enum(ANSWER_MODES),
  customerType: z.enum(CUSTOMER_TYPES).nullable(),
  customerId: z.string().nullable(),
  assessorName: z.string().nullable(),
  assessorEmailMasked: z.string().nullable(),
  assessor: assessorResponse,
  /** The customer chose "Submit anonymously": only platform staff see who answered. */
  anonymous: z.boolean(),
  status: z.enum(ASSESSMENT_STATUSES),
  progress: progressResponse,
  startedAt: z.string(),
  /** The latest autosave of answers or remarks; null until something is saved. A draft's "Last saved". */
  lastSavedAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
  /** The assessment's own NA-excluding mean rating, 1 dp; null on a DRAFT (no score until it is submitted), when nothing is rated, on an IMPORT_EXPORT assessment, and on a customer's without `assessments.scores`. */
  score: z.number().nullable(),
  /** The same per direction on an IMPORT_EXPORT assessment; null on a SINGLE one (and, like `score`, on a DRAFT and on a customer's without `assessments.scores`). */
  importScore: z.number().nullable(),
  exportScore: z.number().nullable(),
});
export type HistoryRowDto = z.infer<typeof historyRowResponse>;

export const assessmentListQuery = listQuerySchema.extend({
  cycleId: idSchema.optional(),
  acoId: idSchema.optional(),
  kind: z.enum(ASSESSMENT_KINDS).optional(),
  status: z.enum(ASSESSMENT_STATUSES).optional(),
  customerType: z.enum(CUSTOMER_TYPES).optional(),
  surveyType: z.enum(SURVEY_TYPES).optional(),
});
export type AssessmentListQuery = z.infer<typeof assessmentListQuery>;

export const detailAnswerResponse = answerResponse.extend({
  code: z.string(),
  text: z.string(),
  category: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  subcategory: z.object({ id: z.string(), code: z.string(), name: z.string() }).nullable(),
});

/** `GET /assessments/:id`: the read-only return, every form question with its answer (IMPORT_EXPORT: every question twice, IMPORT then EXPORT, each with its `direction`). */
export const assessmentDetailResponse = historyRowResponse.extend({
  survey: formSurveyResponse,
  answers: z.array(detailAnswerResponse),
  /** The section remarks in form order (sections without one are left out). */
  sectionRemarks: z.array(sectionRemarkResponse),
});
export type AssessmentDetailDto = z.infer<typeof assessmentDetailResponse>;

export const exportQuery = z.object({
  cycleId: idSchema,
  acoId: idSchema.optional(),
  kind: z.enum(ASSESSMENT_KINDS).optional(),
  status: z.enum(ASSESSMENT_STATUSES).optional(),
});
export type ExportQuery = z.infer<typeof exportQuery>;

export const assessmentParams = z.object({ id: idSchema });
