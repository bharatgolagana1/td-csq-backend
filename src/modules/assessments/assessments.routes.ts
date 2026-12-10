import { z } from 'zod';

import { route } from '../../core/http.js';

import {
  assessmentDetailResponse,
  assessmentListQuery,
  assessmentParams,
  assessmentResponse,
  exportQuery,
  historyRowResponse,
  patchAnswersBody,
  patchAnswersResponse,
  patchSectionRemarksBody,
  patchSectionRemarksResponse,
  selfAssessmentResponse,
  selfOverviewResponse,
  selfParams,
  selfTypesResponse,
} from './assessments.schemas.js';
import {
  exportAssessmentsCsv,
  getAssessment,
  getSelfOverview,
  getSelfTypes,
  listAssessments,
  patchSelfAnswers,
  patchSelfSectionRemarks,
  startSelf,
  submitSelf,
} from './assessments.service.js';

// `/export` and `/self/…` are declared before `/:id` so Express never reads them as an id.
export const assessmentsRoutes = [
  route({
    method: 'get',
    path: '/',
    policy: { kind: 'task', task: 'assessments.view' },
    summary: 'Assessment history: one row per assessment with masked assessor identity and own score',
    query: assessmentListQuery,
    response: z.array(historyRowResponse),
    handler: ({ ctx, query }) => listAssessments(ctx, query),
  }),
  route({
    method: 'get',
    path: '/export',
    policy: { kind: 'task', task: 'assessments.view' },
    summary: 'CSV of a cycle’s assessments, one row per assessment and question',
    query: exportQuery,
    handler: async ({ ctx, query, res }) => {
      const { fileName, csv } = await exportAssessmentsCsv(ctx, query);
      res.status(200).type('text/csv').attachment(fileName).send(csv);
      return undefined;
    },
  }),

  route({
    method: 'get',
    path: '/self',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'The survey types the operator self-assesses (its operations)',
    response: selfTypesResponse,
    handler: ({ ctx }) => getSelfTypes(ctx),
  }),
  route({
    method: 'get',
    path: '/self/:surveyType',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'The operator’s self-assessment of a survey type: the draft in progress, if any, and the latest submitted (any time, not tied to a cycle)',
    params: selfParams,
    response: selfOverviewResponse,
    handler: ({ ctx, params }) => getSelfOverview(ctx, params.surveyType),
  }),
  route({
    method: 'post',
    path: '/self/:surveyType',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'Start a self-assessment of the survey type (or return the one in progress), on the latest published survey',
    params: selfParams,
    response: selfAssessmentResponse,
    handler: ({ ctx, params }) => startSelf(ctx, params.surveyType),
  }),
  route({
    method: 'patch',
    path: '/self/:surveyType/answers',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'Autosave answers of the self-assessment in progress (merge by question); returns progress',
    params: selfParams,
    body: patchAnswersBody,
    response: patchAnswersResponse,
    handler: ({ ctx, params, body }) => patchSelfAnswers(ctx, params.surveyType, body.answers),
  }),
  route({
    method: 'patch',
    path: '/self/:surveyType/remarks',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'Autosave section remarks of the self-assessment in progress (merge by category; an empty remark clears it)',
    params: selfParams,
    body: patchSectionRemarksBody,
    response: patchSectionRemarksResponse,
    handler: ({ ctx, params, body }) => patchSelfSectionRemarks(ctx, params.surveyType, body.sectionRemarks),
  }),
  route({
    method: 'post',
    path: '/self/:surveyType/submit',
    policy: { kind: 'task', task: 'assessments.self' },
    summary: 'Submit the self-assessment in progress (every question answered, every section remarked); locks it',
    params: selfParams,
    response: assessmentResponse,
    handler: ({ ctx, params }) => submitSelf(ctx, params.surveyType),
  }),

  route({
    method: 'get',
    path: '/:id',
    policy: { kind: 'task', task: 'assessments.view' },
    summary: 'Read-only return: every form question with its answer, and the section remarks',
    params: assessmentParams,
    response: assessmentDetailResponse,
    handler: ({ ctx, params }) => getAssessment(ctx, params.id),
  }),
];
