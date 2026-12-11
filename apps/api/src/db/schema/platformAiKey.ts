// fork: platform (server-wide) Anthropic API key set from Admin -> AI Models.
// System-scoped single row; see migrations/2027-02-16-220000-platform-ai-key.sql.
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const platformAiKey = pgTable('platform_ai_key', {
  id: text('id').primaryKey().default('global'),
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  keyLast4: text('key_last4').notNull(),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
