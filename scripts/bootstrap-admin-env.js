import 'dotenv/config';
import argon2 from 'argon2';
import { pool } from '../src/db.js';

// Optional one-time account verification for the live Render database.
// It reports only record-presence flags and never exposes credentials or hashes.
const diagnosticEmail = String(process.env.ADMIN_DIAGNOSTIC_EMAIL || '').trim().toLowerCase();
if (diagnosticEmail) {
  try {
    if (!/^[^\s@]+@unidel\.edu\.ng$/.test(diagnosticEmail)) {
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

// Guarded, one-time recovery for the first faculty Super Administrator.
// Enable only through private Render environment variables, then remove them after success.
if (process.env.ADMIN_RECOVERY_AUTO === 'true') {
  const email = String(process.env.ADMIN_RECOVERY_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_RECOVERY_PASSWORD || '');
  const confirmation = process.env.ADMIN_RECOVERY_CONFIRM || '';
  const client = await pool.connect();
  try {
    const recoveryAttempt = confirmation === 'RESET_MY_SUPER_ADMIN_PASSWORD_ONCE' ? 1
      : confirmation === 'RESET_MY_SUPER_ADMIN_PASSWORD_SECOND_ATTEMPT' ? 2 : 0;
    const recoveryAuditAction = recoveryAttempt === 1
      ? 'admin.super_admin_password_recovered'
      : 'admin.super_admin_password_recovered_second_attempt';
    if (!recoveryAttempt ||
        !/^[^\s@]+@unidel\.edu\.ng$/.test(email) ||
        password.length < 12 || password.length > 128) {
      throw new Error('Recovery details are incomplete or invalid. Check the secured ADMIN_RECOVERY_* environment variables.');
    }
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
    const prior = await client.query(
      'SELECT id FROM audit_logs WHERE action=$1 LIMIT 1',
      [recoveryAuditAction]
    );
    if (prior.rowCount) throw new Error('This guarded Super Administrator recovery attempt has already been used; no changes made.');
    const account = await client.query(
      `SELECT u.id FROM users u
       JOIN faculty_admin_profiles fp ON fp.user_id=u.id
       JOIN admin_roles ar ON ar.user_id=u.id AND ar.role='super_admin'
       WHERE LOWER(u.email)=$1 AND u.account_type='faculty_admin' AND u.account_status='active'
       FOR UPDATE OF u`,
      [email]
    );
    if (!account.rowCount) throw new Error('No active faculty Super Administrator matches the recovery email.');
    const userId = account.rows[0].id;
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    if (!(await argon2.verify(passwordHash, password))) {
      throw new Error('New password hash verification failed; no password change committed.');
    }
    await client.query('UPDATE users SET password_hash=$1, updated_at=NOW() WHERE id=$2', [passwordHash, userId]);
    // The PostgreSQL session table is created by the web app's session store.
    // During startup recovery it may not exist yet, so check before invalidating sessions.
    const sessionTable = await client.query("SELECT to_regclass('public.user_sessions') AS table_name");
    if (sessionTable.rows[0].table_name) {
      await client.query("DELETE FROM public.user_sessions WHERE sess->>'userId'=$1", [userId]);
      console.log('Existing Super Administrator sessions invalidated.');
    } else {
      console.log('No session table exists yet; session invalidation skipped.');
    }
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'user', $1, $3::jsonb)`,
      [userId, recoveryAuditAction, JSON.stringify({ method: 'guarded_one_time_render_recovery', attempt: recoveryAttempt })]
    );
    await client.query('COMMIT');
    console.log('One-time faculty Super Administrator password recovery completed successfully.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Faculty Super Administrator recovery failed:', error.message);
    process.exitCode = 1;
  } finally {
    client.release();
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
