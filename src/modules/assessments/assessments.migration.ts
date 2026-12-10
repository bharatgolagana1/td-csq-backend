import { sharedAnswers } from './assessments.form.js';
import { AssessmentModel, LEGACY_SELF_INDEX_KEY, type AssessmentDoc } from './assessments.model.js';

/** Run before serving requests. Archive original notes and mirror a lossless shared value.
 * Legacy combined values may exceed 2000 characters; never truncate them. The limit
 * applies to new input. Raw collection updates also preserve historical timestamps.
 */
export async function migrateSharedComments(): Promise<number> {
  let migrated = 0;
  const cursor = AssessmentModel.collection.find({ sharedCommentsVersion: { $ne: 1 } });
  for await (const raw of cursor) {
    const doc = raw as unknown as AssessmentDoc;
    const answers = doc.answers;
    const legacyDirectionalComments = answers
      .filter((answer) => typeof answer.comment === 'string')
      .map(({ questionId, direction, comment }) => ({ questionId, direction: direction ?? null, comment }));
    const result = await AssessmentModel.collection.updateOne(
      { _id: doc._id, sharedCommentsVersion: { $ne: 1 }, answers: raw['answers'] },
      { $set: { answers: sharedAnswers(answers), legacyDirectionalComments, sharedCommentsVersion: 1 } },
    );
    migrated += result.modifiedCount;
  }
  return migrated;
}

const NAMESPACE_NOT_FOUND = 26;

/**
 * Self-assessments no longer belong to a cycle, so an operator holds many per
 * survey type: drop the unique { cycleId, acoId, surveyType, kind } index the
 * one-per-cycle rule kept, after the model's own index builds. Idempotent;
 * returns the names dropped.
 */
export async function migrateSelfAssessmentIndex(): Promise<string[]> {
  await AssessmentModel.init();
  let indexes: { name?: string; key: Record<string, unknown> }[];
  try {
    indexes = await AssessmentModel.collection.indexes();
  } catch (error) {
    if ((error as { code?: number }).code === NAMESPACE_NOT_FOUND) return [];
    throw error;
  }
  const legacy = indexes.filter((index) => {
    const fields = Object.keys(index.key);
    return fields.length === LEGACY_SELF_INDEX_KEY.length && fields.every((field, i) => field === LEGACY_SELF_INDEX_KEY[i]);
  });
  const dropped: string[] = [];
  for (const index of legacy) {
    if (!index.name) continue;
    await AssessmentModel.collection.dropIndex(index.name);
    dropped.push(index.name);
  }
  return dropped;
}
