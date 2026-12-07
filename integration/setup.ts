import { applyD1Migrations, env } from 'cloudflare:test';
import { z } from 'zod';

const migrationSchema = z.array(
  z.object({
    name: z.string(),
    queries: z.array(z.string()),
  }),
);

const migrations = migrationSchema.parse(JSON.parse(env.TEST_MIGRATIONS));

await applyD1Migrations(env.DB, migrations);
