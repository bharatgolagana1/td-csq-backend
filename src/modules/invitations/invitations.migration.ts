import { InvitationModel } from './invitations.model.js';

const NAMESPACE_NOT_FOUND = 26;

/**
 * A customer's invitations of a cycle now share one link, so `tokenHash` is no
 * longer unique: drop the unique index the one-link-per-invitation rule kept,
 * then build the schema's indexes. Run at boot before serving; idempotent.
 * Returns the names dropped.
 */
export async function migrateInvitationTokenIndex(): Promise<string[]> {
  // The automatic build fails on the conflicting legacy index; the explicit build below follows the drop.
  await InvitationModel.init().catch(() => undefined);
  let indexes: { name?: string; key: Record<string, unknown>; unique?: boolean }[];
  try {
    indexes = await InvitationModel.collection.indexes();
  } catch (error) {
    if ((error as { code?: number }).code === NAMESPACE_NOT_FOUND) return [];
    throw error;
  }
  const dropped: string[] = [];
  for (const index of indexes) {
    const fields = Object.keys(index.key);
    if (index.unique === true && fields.length === 1 && fields[0] === 'tokenHash' && index.name) {
      await InvitationModel.collection.dropIndex(index.name);
      dropped.push(index.name);
    }
  }
  await InvitationModel.createIndexes();
  return dropped;
}
