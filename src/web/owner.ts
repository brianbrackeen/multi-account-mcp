import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { settings, users } from '../db/schema.js';

export type SetupState = 'needed' | 'complete';

// Setup is complete only when the completion marker is set — which happens in
// the same transaction that creates the fully-enrolled owner. Until then the
// wizard owns the whole app, and once set it can never run again
// through the web.
export function getSetupState(db: Db): SetupState {
  const row = db.select().from(settings).where(eq(settings.key, 'setup_completed')).get();
  return row?.value === '1' ? 'complete' : 'needed';
}

export function getOwner(db: Db) {
  return db.select().from(users).orderBy(users.id).limit(1).get();
}
