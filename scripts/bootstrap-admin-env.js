import 'dotenv/config';
import argon2 from 'argon2';
import { pool } from '../src/db.js';

// Optional one-time account verification for the live Render database.
// It reports only record-presence flags and never exposes credentials or hashes.
const diagnosticEmail = String(process.env.ADMIN_DIAGNOSTIC_EMAIL || '').trim().toLowerCase();
if (diagnosticEmail) {
  try {
    if (!/^[^\\s@]+@unidel\\.edu\\.ng$/.test(diagnosticEmail)) {
      throw new Error('ADMIN_DIAGNOSTIC_EMAIL must be a UNIDEL institutional email.');
    }
    const result = await pool.query(
      'SELECT u.account_type, u.account_status, u.password_hash, ' +
      '(p.user_id IS NOT NULL) AS profile_exists, ar.role AS admin_role ' +
      'FROM users u LEFT JOIN faculty_admin_profiles p ON p.user_id = u.id ' +
      'LEFT JOIN admin_roles ar ON ar.user_id = u.id WHERE LOWER(u.email) = $1',
      [diagnosticEmail]
    );
    const account = result.rows[0];
    console.log('Faculty administrator account diagnostic:', JSON.stringify({
      accountFound: Boolean(account),
      accountType: account?.account_type || null,
      accountActive: account?.account_status === 'active',
      profileFound: account?.profile_exists === true,
      administratorRole: account?.admin_role || null,
      passwordHashPresent: Boolean(account?.password_hash)
    }));
  } catch (error) {
    console.error('Faculty administrator account diagnostic failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
  process.exit();
}

// Render Free does not provide shell access or one-off jobs. This guarded
// startup task creates the first faculty Super Administrator only when
// explicitly enabled and only while the administrator table is empty.
if (process.env.ADMIN_BOOTSTRAP_AUTO !== 'true') {
  console.log('Faculty administrator bootstrap not requested.');
  process.exit(0);
}

const fullName = String(process.env.ADMIN_BOOTSTRAP_NAME || '').trim();
const email = String(process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
const title = String(process.env.ADMIN_BOOTSTRAP_TITLE || 'Faculty Administrator').trim();
const password = String(process.env.ADMIN_BOOTSTRAP_PASSWORD || '');
const confirmation = process.env.ADMIN_BOOTSTRAP_CONFIRM || '';

const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(73192, 1)');

  const existing = await client.query('SELECT COUNT(*)::int AS count FROM admin_roles');
  if (existing.rows[0].count > 0) {
    await client.query('COMMIT');
    console.log('Faculty administrator bootstrap already closed; no account changes made.');
  } else {
    if (confirmation !== 'I_HAVE_SECURED_DATABASE_ACCESS') {
      throw new Error('Bootstrap confirmation is missing or invalid.');
    }
    if (fullName.length < 3 || fullName.length > 180 ||
        !/^[^\s@]+@unidel\.edu\.ng$/.test(email) ||
        title.length < 2 || title.length > 120 ||
        password.length < 12 || password.length > 128) {
      throw new Error('Bootstrap details are incomplete or invalid. Check the secured ADMIN_BOOTSTRAP_* environment variables.');
    }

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
    console.log('First faculty Super Administrator created successfully.');
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Faculty administrator bootstrap failed:', error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
