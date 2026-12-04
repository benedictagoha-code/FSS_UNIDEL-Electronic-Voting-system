import 'dotenv/config';
import argon2 from 'argon2';
import { pool } from '../src/db.js';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const fullName = String(process.env.ADMIN_BOOTSTRAP_NAME || '').trim();
const email = String(process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
const title = String(process.env.ADMIN_BOOTSTRAP_TITLE || 'Faculty Administrator').trim();
const password = String(process.env.ADMIN_BOOTSTRAP_PASSWORD || '');
if (fullName.length < 3 || fullName.length > 180 ||
    !/^[^\\s@]+@unidel\\.edu\\.ng$/.test(email) ||
    title.length < 2 || title.length > 120 ||
    password.length < 12 || password.length > 128) {
  console.error('Set ADMIN_BOOTSTRAP_NAME, ADMIN_BOOTSTRAP_EMAIL (UNIDEL address), ADMIN_BOOTSTRAP_TITLE and ADMIN_BOOTSTRAP_PASSWORD (12–128 characters) in the secured deployment environment.');
  process.exit(1);
}
if (process.env.ADMIN_BOOTSTRAP_CONFIRM !== 'I_HAVE_SECURED_DATABASE_ACCESS') {
  console.error('Set ADMIN_BOOTSTRAP_CONFIRM=I_HAVE_SECURED_DATABASE_ACCESS for this one-time operation.');
  process.exit(1);
}
const rl = createInterface({ input, output });
const client = await pool.connect();
try {
  const confirm = await rl.question(`Create the first faculty super administrator for ${email}? Type YES to continue: `);
  if (confirm !== 'YES') throw new Error('Cancelled.');
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
  const existing = await client.query('SELECT COUNT(*)::int AS count FROM admin_roles');
  if (existing.rows[0].count !== 0) throw new Error('Bootstrap is closed because an administrator role already exists.');
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  const created = await client.query(
    `INSERT INTO users (account_type, email, password_hash)
     VALUES ('faculty_admin', $1, $2) RETURNING id`,
    [email, passwordHash]
  );
  const userId = created.rows[0].id;
  await client.query(
    'INSERT INTO faculty_admin_profiles (user_id, full_name, title) VALUES ($1, $2, $3)',
    [userId, fullName, title]
  );
  await client.query(
    "INSERT INTO admin_roles (user_id, role) VALUES ($1, 'super_admin')",
    [userId]
  );
  await client.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'admin.bootstrap', 'user', $1, $2::jsonb)`,
    [userId, JSON.stringify({ role: 'super_admin', accountType: 'faculty_admin', email })]
  );
  await client.query('COMMIT');
  console.log('First faculty super administrator created. Sign in with the institutional email and password.');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Administrator bootstrap failed:', error.message);
  process.exitCode = 1;
} finally {
  rl.close();
  client.release();
  await pool.end();
}
