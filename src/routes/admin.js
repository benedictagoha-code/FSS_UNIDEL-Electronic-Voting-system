import { Router } from 'express';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireAdmin } from '../middleware/requireAdmin.js';

const router = Router();
const moderationSchema = z.object({
  action: z.enum(['mute','suspend','deactivate','restore']),
  reason: z.string().trim().min(5).max(1000),
  durationHours: z.number().int().min(1).max(8760).optional()
});

function maskPhone(value) {
  if (!value || value.length < 7) return 'Hidden';
  return value.slice(0, 4) + '••••' + value.slice(-3);
}


const roleSchema = z.object({
  role: z.enum(['super_admin','election_admin','finance_admin','moderator','results_officer'])
});

router.get('/administrators', requireAdmin(['super_admin']), async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.account_type, u.email, u.matric_number,
              COALESCE(fp.full_name, sp.full_name) AS full_name,
              fp.title AS faculty_title, ar.role, ar.created_at
       FROM admin_roles ar
       JOIN users u ON u.id = ar.user_id
       LEFT JOIN faculty_admin_profiles fp ON fp.user_id = u.id
       LEFT JOIN student_profiles sp ON sp.user_id = u.id
       ORDER BY full_name, ar.role`
    );
    res.json({ administrators: result.rows });
  } catch (error) { next(error); }
});

const facultyAccountSchema = z.object({
  fullName: z.string().trim().min(3).max(180),
  email: z.string().trim().email().max(254).transform(v => v.toLowerCase()).refine(v => /^[^\s@]+@unidel\.edu\.ng$/.test(v), 'Use a University of Delta institutional email.'),
  title: z.string().trim().min(2).max(120),
  password: z.string().min(12).max(128),
  role: z.enum(['super_admin','election_admin','finance_admin','moderator','results_officer'])
});

router.post('/administrators/faculty', requireAdmin(['super_admin']), async (req, res, next) => {
  const parsed = facultyAccountSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Check the faculty administrator details.', details: parsed.error.flatten().fieldErrors });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
    const passwordHash = await argon2.hash(parsed.data.password, { type: argon2.argon2id });
    const created = await client.query(
      `INSERT INTO users (account_type, email, password_hash)
       VALUES ('faculty_admin', $1, $2) RETURNING id`,
      [parsed.data.email, passwordHash]
    );
    const userId = created.rows[0].id;
    await client.query(
      'INSERT INTO faculty_admin_profiles (user_id, full_name, title) VALUES ($1, $2, $3)',
      [userId, parsed.data.fullName, parsed.data.title]
    );
    await client.query(
      'INSERT INTO admin_roles (user_id, role, granted_by) VALUES ($1, $2, $3)',
      [userId, parsed.data.role, req.session.userId]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'admin.faculty_account_created', 'user', $2, $3::jsonb)`,
      [req.session.userId, userId, JSON.stringify({ role: parsed.data.role, email: parsed.data.email })]
    );
    await client.query('COMMIT');
    res.status(201).json({ message: 'Faculty administrator account created and role assigned.' });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: 'That institutional email is already registered.' });
    next(error);
  } finally { client.release(); }
});

router.post('/administrators/:userId/password-reset', requireAdmin(['super_admin']), async (req, res, next) => {
  if (req.params.userId === req.session.userId) {
    return res.status(400).json({ error: 'Use your own account password-change process to change your password.' });
  }
  const temporaryPassword = crypto.randomBytes(24).toString('base64url');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT u.id
       FROM users u
       JOIN admin_roles ar ON ar.user_id = u.id
       WHERE u.id = $1 AND u.account_status = 'active'
       FOR UPDATE OF u`,
      [req.params.userId]
    );
    if (!target.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active administrator account not found.' });
    }
    const passwordHash = await argon2.hash(temporaryPassword, { type: argon2.argon2id });
    await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, req.params.userId]);
    // Invalidate all existing sessions for the account whose password is being reset.
    await client.query("DELETE FROM user_sessions WHERE sess->>'userId' = $1", [req.params.userId]);
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'admin.password_reset', 'user', $2, $3::jsonb)`,
      [req.session.userId, req.params.userId, JSON.stringify({ method: 'super_admin_temporary_password' })]
    );
    await client.query('COMMIT');
    return res.json({
      message: 'Temporary password generated. It is displayed only in this response; share it securely and ask the administrator to change it after signing in.',
      temporaryPassword
    });
  } catch (error) {
    await client.query('ROLLBACK');
    return next(error);
  } finally {
    client.release();
  }
});

router.post('/administrators/:userId/roles', requireAdmin(['super_admin']), async (req, res, next) => {
  const parsed = roleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Select a valid administrator role.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize administrator-role and super-admin protection changes.
    await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
    const superAdmins = await client.query("SELECT user_id FROM admin_roles WHERE role='super_admin' FOR UPDATE");
    const user = await client.query(
      `SELECT u.id FROM users u
       LEFT JOIN student_profiles sp ON sp.user_id = u.id
       LEFT JOIN faculty_admin_profiles fp ON fp.user_id = u.id
       WHERE u.id = $1 AND u.account_status = 'active'
         AND ((u.account_type='student' AND sp.user_id IS NOT NULL)
           OR (u.account_type='faculty_admin' AND fp.user_id IS NOT NULL))
       FOR UPDATE OF u`,
      [req.params.userId]
    );
    if (!user.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active administrator account not found.' });
    }
    const existingRole = await client.query("SELECT role FROM admin_roles WHERE user_id=$1 FOR UPDATE",[req.params.userId]);
    if (existingRole.rowCount && existingRole.rows[0].role==='super_admin' &&
        parsed.data.role!=='super_admin' && superAdmins.rowCount<=1) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'The last super administrator cannot be demoted.'});
    }
    await client.query(
      `INSERT INTO admin_roles (user_id, role, granted_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, created_at = NOW()`,
      [req.params.userId, parsed.data.role, req.session.userId]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'user', $3, $4::jsonb)`,
      [
        req.session.userId,
        existingRole.rowCount ? 'admin.role_changed' : 'admin.role_granted',
        req.params.userId,
        JSON.stringify({
          previousRole: existingRole.rowCount ? existingRole.rows[0].role : null,
          role: parsed.data.role
        })
      ]
    );
    await client.query('COMMIT');
    res.json({ message: 'Administrator role assigned.' });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

router.delete('/administrators/:userId/roles', requireAdmin(['super_admin']), async (req, res, next) => {
  if (req.params.userId === req.session.userId) return res.status(400).json({ error: 'You cannot remove your own administrator role.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize administrator-role and super-admin protection changes.
    await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
    const superAdmins = await client.query("SELECT user_id FROM admin_roles WHERE role='super_admin' FOR UPDATE");
    const existingRole = await client.query("SELECT role FROM admin_roles WHERE user_id=$1 FOR UPDATE",[req.params.userId]);
    if (existingRole.rowCount && existingRole.rows[0].role==='super_admin' && superAdmins.rowCount<=1) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'The last super administrator cannot be removed.'});
    }
    const removed = await client.query('DELETE FROM admin_roles WHERE user_id = $1 RETURNING role', [req.params.userId]);
    if (!removed.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Administrator role not found.' });
    }
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'admin.role_revoked', 'user', $2, $3::jsonb)`,
      [req.session.userId, req.params.userId, JSON.stringify({ previousRole: removed.rows[0].role })]
    );
    await client.query('COMMIT');
    res.json({ message: 'Administrator role removed.' });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

router.get('/me', requireAdmin(), (req, res) => {
  res.json({ roles: req.adminRoles });
});

 
// Read-only audit register. Ballot selections and authentication secrets are never queried here.
router.get('/audit-logs', requireAdmin(['super_admin']), async (req, res, next) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit || '50', 10) || 50, 1), 100);
  const offset = Math.max(Number.parseInt(req.query.offset || '0', 10) || 0, 0);
  const action = String(req.query.action || '').trim().slice(0, 100);
  const entityType = String(req.query.entityType || '').trim().slice(0, 80);
  try {
    const [logs, count] = await Promise.all([
      pool.query(
        `SELECT al.id, al.action, al.entity_type, al.entity_id, al.metadata, al.created_at,
                COALESCE(fp.full_name, p.full_name) AS actor_name,
                u.matric_number AS actor_matric_number, u.email AS actor_email
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_user_id
         LEFT JOIN student_profiles p ON p.user_id = u.id
         LEFT JOIN faculty_admin_profiles fp ON fp.user_id = u.id
         WHERE ($1::text = '' OR al.action ILIKE '%' || $1 || '%')
           AND ($2::text = '' OR al.entity_type = $2)
         ORDER BY al.created_at DESC, al.id DESC
         LIMIT $3 OFFSET $4`,
        [action, entityType, limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM audit_logs
         WHERE ($1::text = '' OR action ILIKE '%' || $1 || '%')
           AND ($2::text = '' OR entity_type = $2)`,
        [action, entityType]
      )
    ]);
    res.json({ logs: logs.rows, total: count.rows[0].total, limit, offset });
  } catch (error) { next(error); }
});

router.get('/users', requireAdmin(['super_admin','moderator']), async (req, res, next) => {
  const search = String(req.query.search || '').trim().slice(0, 100);
  const status = ['active','suspended','deactivated'].includes(req.query.status) ? req.query.status : null;
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit || '50', 10) || 50, 1), 100);
  const offset = Math.max(Number.parseInt(req.query.offset || '0', 10) || 0, 0);
  try {
    const result = await pool.query(
      `SELECT u.id, u.matric_number, u.account_status, u.muted_until, u.created_at,
              p.full_name, p.department, p.level, u.phone_e164
       FROM users u JOIN student_profiles p ON p.user_id = u.id
       WHERE ($1::text IS NULL OR u.account_status = $1)
         AND ($2::text = '' OR
              u.matric_number ILIKE '%' || $2 || '%' OR
              p.full_name ILIKE '%' || $2 || '%' OR
              p.department ILIKE '%' || $2 || '%' OR
              p.level ILIKE '%' || $2 || '%')
       ORDER BY p.full_name ASC LIMIT $3 OFFSET $4`,
      [status, search, limit, offset]
    );
    res.json({
      users: result.rows.map(({ phone_e164, ...user }) => ({ ...user, phoneMasked: maskPhone(phone_e164) })),
      limit, offset
    });
  } catch (error) { next(error); }
});

router.post('/users/:userId/moderation', requireAdmin(['super_admin','moderator']), async (req, res, next) => {
  const parsed = moderationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Provide a valid moderation action and reason.', details: parsed.error.flatten().fieldErrors });
  if (req.params.userId === req.session.userId && ['suspend','deactivate'].includes(parsed.data.action)) {
    return res.status(400).json({ error: 'You cannot suspend or deactivate your own account.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize administrator-role and super-admin protection changes.
    await client.query('SELECT pg_advisory_xact_lock(73192, 1)');
    const superAdmins = await client.query("SELECT user_id FROM admin_roles WHERE role='super_admin' FOR UPDATE");
    const target = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.params.userId]);
    if (!target.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student account not found.' });
    }
    const targetRole = await client.query("SELECT role FROM admin_roles WHERE user_id=$1",[req.params.userId]);
    // Moderators may act on student accounts, but administrator accounts can
    // only be moderated by a super administrator.
    if (targetRole.rowCount && !req.adminRoles.includes('super_admin')) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Only a super administrator may moderate another administrator account.' });
    }
    if (['suspend','deactivate'].includes(parsed.data.action) &&
        targetRole.rowCount && targetRole.rows[0].role==='super_admin' && superAdmins.rowCount<=1) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'The last super administrator cannot be suspended or deactivated.'});
    }

    const { action, reason, durationHours } = parsed.data;
    let endsAt = null;
    if (action === 'mute') {
      if (!durationHours) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'A mute duration in hours is required.' });
      }
      endsAt = new Date(Date.now() + durationHours * 3600000);
      await client.query('UPDATE users SET muted_until = $1, updated_at = NOW() WHERE id = $2', [endsAt, req.params.userId]);
    } else if (action === 'suspend') {
      await client.query("UPDATE users SET account_status = 'suspended', updated_at = NOW() WHERE id = $1", [req.params.userId]);
    } else if (action === 'deactivate') {
      await client.query("UPDATE users SET account_status = 'deactivated', updated_at = NOW() WHERE id = $1", [req.params.userId]);
    } else {
      await client.query("UPDATE users SET account_status = 'active', muted_until = NULL, updated_at = NOW() WHERE id = $1", [req.params.userId]);
    }

    await client.query(
      `INSERT INTO moderation_actions (target_user_id, actor_user_id, action, reason, ends_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.params.userId, req.session.userId, action, reason, endsAt]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'user', $3, $4::jsonb)`,
      [req.session.userId, `user.${action}`, req.params.userId, JSON.stringify({ reason, endsAt })]
    );
    await client.query('COMMIT');
    res.json({ message: `Account ${action} action recorded.` });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});


// Election setup and nomination payment review.
const electionSchema = z.object({
  title: z.string().trim().min(3).max(180),
  description: z.string().max(3000).optional().default(''),
  nominationOpensAt: z.string().datetime().optional(),
  nominationClosesAt: z.string().datetime().optional()
});
const officeSchema = z.object({
  title: z.string().trim().min(2).max(120),
  nominationFeeNaira: z.number().finite().min(0).max(100000000),
  seats: z.number().int().min(1).max(20).optional().default(1)
});
const paymentSettingsSchema = z.object({
  bankName: z.string().trim().min(2).max(100),
  accountName: z.string().trim().min(2).max(180),
  accountNumber: z.string().trim().min(6).max(30),
  instructions: z.string().max(2000).optional().default('')
});
const paymentDecisionSchema = z.object({ decision: z.enum(['verified','rejected']), reason: z.string().trim().min(5).max(1000) });

router.post('/elections', requireAdmin(['super_admin','election_admin']), async (req,res,next)=>{
  const parsed=electionSchema.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error:'Provide a valid election title and nomination dates.'});
  const d=parsed.data;
  if(d.nominationOpensAt&&d.nominationClosesAt&&new Date(d.nominationClosesAt)<=new Date(d.nominationOpensAt)) return res.status(400).json({error:'Nomination closing time must be after opening time.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const r=await client.query(
      "INSERT INTO elections(title,description,status,nomination_opens_at,nomination_closes_at,created_by) VALUES($1,$2,'draft',$3,$4,$5) RETURNING *",
      [d.title,d.description,d.nominationOpensAt||null,d.nominationClosesAt||null,req.session.userId]);
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'election.created','election',$2,$3::jsonb)",
      [req.session.userId,r.rows[0].id,JSON.stringify({title:d.title,nominationOpensAt:d.nominationOpensAt||null,nominationClosesAt:d.nominationClosesAt||null})]);
    await client.query('COMMIT');
    res.status(201).json({election:r.rows[0]});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
router.post('/elections/:id/offices', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const p=officeSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide a valid office title, fee and number of seats.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const election=await client.query("SELECT id FROM elections WHERE id=$1 AND status='draft' FOR UPDATE",[req.params.id]);
    if(!election.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Draft election not found.'});}
    const r=await client.query(
      "INSERT INTO election_offices(election_id,title,nomination_fee_kobo,seats) VALUES($1,$2,$3,$4) RETURNING *",
      [req.params.id,p.data.title,Math.round(p.data.nominationFeeNaira*100),p.data.seats]);
    await client.query(
      "INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'election.office_created','election_office',$2,$3::jsonb)",
      [req.session.userId,r.rows[0].id,JSON.stringify({electionId:req.params.id,title:p.data.title,seats:p.data.seats,nominationFeeNaira:p.data.nominationFeeNaira})]);
    await client.query('COMMIT');
    res.status(201).json({office:r.rows[0]});
  }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'That office already exists in this election.'});next(e);}
  finally{client.release();}
});
router.post('/elections/:id/open-nominations', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const election=await client.query("SELECT id,title,status FROM elections WHERE id=$1 FOR UPDATE",[req.params.id]);
    if(!election.rowCount||election.rows[0].status!=='draft'){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Election must be a draft before nominations can open.'});
    }
    const offices=await client.query('SELECT 1 FROM election_offices WHERE election_id=$1 LIMIT 1',[req.params.id]);
    if(!offices.rowCount){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Create at least one office before opening nominations.'});
    }
    await client.query("UPDATE elections SET status='nominations_open' WHERE id=$1",[req.params.id]);
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id) VALUES($1,'election.nominations_opened','election',$2)",[req.session.userId,req.params.id]);
    await client.query('COMMIT');
    res.json({election:election.rows[0],message:'Nominations are now open.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
router.put('/nomination-payment-settings', requireAdmin(['super_admin','finance_admin']), async(req,res,next)=>{
  const p=paymentSettingsSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide valid payment account details.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query(`INSERT INTO nomination_payment_settings(id,bank_name,account_name,account_number,payment_instructions,updated_by)
      VALUES(1,$1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET bank_name=EXCLUDED.bank_name,account_name=EXCLUDED.account_name,
      account_number=EXCLUDED.account_number,payment_instructions=EXCLUDED.payment_instructions,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,
      [p.data.bankName,p.data.accountName,p.data.accountNumber,p.data.instructions,req.session.userId]);
    await client.query(`INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
      VALUES($1,'nomination_payment_settings.updated','settings',NULL,$2::jsonb)`,
      [req.session.userId,JSON.stringify({setting:'nomination_payment_settings',bankName:p.data.bankName,accountName:p.data.accountName,accountNumberLast4:p.data.accountNumber.slice(-4)})]);
    await client.query('COMMIT');
    res.json({message:'Nomination payment instructions updated.'});
  }catch(e){await client.query('ROLLBACK');next(e);}
  finally{client.release();}
});
router.get('/nomination-payment-settings', requireAdmin(['super_admin','finance_admin']), async(req,res,next)=>{
  try{const r=await pool.query("SELECT bank_name,account_name,account_number,payment_instructions,updated_at FROM nomination_payment_settings WHERE id=1");res.json({settings:r.rows[0]||null});}
  catch(e){next(e);}
});
router.get('/nomination-payments', requireAdmin(['super_admin','finance_admin']), async(req,res,next)=>{
  try{
    const r=await pool.query(`SELECT p.id,p.amount_kobo,p.payment_channel,p.transaction_reference,p.verification_status,p.submitted_at,
      n.id AS nomination_id,n.reference,n.eligibility_status,e.title AS election_title,o.title AS office_title,s.full_name,u.matric_number,s.department
      FROM nomination_payments p JOIN nominations n ON n.id=p.nomination_id JOIN elections e ON e.id=n.election_id
      JOIN election_offices o ON o.id=n.office_id JOIN users u ON u.id=n.candidate_user_id JOIN student_profiles s ON s.user_id=u.id
      ORDER BY CASE p.verification_status WHEN 'pending' THEN 0 ELSE 1 END,p.submitted_at DESC LIMIT 200`);
    res.json({payments:r.rows});
  }catch(e){next(e);}
});
router.post('/nomination-payments/:id/decision', requireAdmin(['super_admin','finance_admin']), async(req,res,next)=>{
  const p=paymentDecisionSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide a verification decision and reason.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const r=await client.query(
      `SELECT p.id,p.verification_status,p.nomination_id,n.eligibility_status
       FROM nomination_payments p JOIN nominations n ON n.id=p.nomination_id
       JOIN elections e ON e.id=n.election_id
       WHERE p.id=$1 FOR UPDATE OF e,n,p`,
      [req.params.id]
    );
    if(!r.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Payment record not found.'});}
    if(r.rows[0].eligibility_status==='withdrawn'){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'This nomination has been withdrawn; its payment record is retained and cannot be newly verified.'});
    }
    if(r.rows[0].verification_status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'This payment has already been reviewed.'});}
    await client.query("UPDATE nomination_payments SET verification_status=$1,verified_by=$2,verified_at=NOW() WHERE id=$3",[p.data.decision,req.session.userId,req.params.id]);
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,$2,'nomination_payment',$3,$4::jsonb)",
      [req.session.userId,'nomination_payment.'+p.data.decision,req.params.id,JSON.stringify({reason:p.data.reason,nominationId:r.rows[0].nomination_id})]);
    await client.query('COMMIT');
    res.json({message:'Payment '+p.data.decision+'. Candidate eligibility remains a separate decision.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});


const nominationDecisionSchema = z.object({
  decision: z.enum(['approved','rejected']),
  reason: z.string().trim().min(5).max(1000)
});
router.get('/nominations', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  try{
    const status=['pending','approved','rejected','withdrawn'].includes(req.query.status)?req.query.status:null;
    const r=await pool.query(`SELECT n.id,n.reference,n.eligibility_status,n.submitted_at,n.candidate_user_id,
      e.title AS election_title,o.title AS office_title,s.full_name,u.matric_number,s.department,
      p.verification_status,p.amount_kobo
      FROM nominations n JOIN elections e ON e.id=n.election_id JOIN election_offices o ON o.id=n.office_id
      JOIN users u ON u.id=n.candidate_user_id JOIN student_profiles s ON s.user_id=u.id
      LEFT JOIN nomination_payments p ON p.nomination_id=n.id
      WHERE ($1::text IS NULL OR n.eligibility_status=$1)
      ORDER BY CASE n.eligibility_status WHEN 'pending' THEN 0 ELSE 1 END,n.submitted_at DESC LIMIT 250`,[status]);
    res.json({nominations:r.rows});
  }catch(e){next(e);}
});
router.post('/nominations/:id/eligibility', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const p=nominationDecisionSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide an eligibility decision and reason.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const r=await client.query(`SELECT n.id,n.eligibility_status,p.verification_status,e.status AS election_status
      FROM nominations n JOIN elections e ON e.id=n.election_id
      LEFT JOIN nomination_payments p ON p.nomination_id=n.id
      WHERE n.id=$1 FOR UPDATE OF n,e`,[req.params.id]);
    if(!r.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Nomination not found.'});}
    if(r.rows[0].eligibility_status!=='pending'){await client.query('ROLLBACK');return res.status(409).json({error:'This nomination has already been reviewed.'});}
    if(r.rows[0].election_status!=='nominations_open'){await client.query('ROLLBACK');return res.status(409).json({error:'Candidate eligibility decisions must be completed before nominations close.'});}
    if(p.data.decision==='approved' && r.rows[0].verification_status!=='verified'){await client.query('ROLLBACK');return res.status(409).json({error:'Payment must be verified before candidate eligibility can be approved.'});}
    await client.query('UPDATE nominations SET eligibility_status=$1 WHERE id=$2',[p.data.decision,req.params.id]);
    await client.query(`INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
      VALUES($1,$2,'nomination',$3,$4::jsonb)`,[req.session.userId,'nomination.eligibility_'+p.data.decision,req.params.id,JSON.stringify({reason:p.data.reason})]);
    await client.query('COMMIT');
    res.json({message:'Candidate eligibility decision recorded.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});


const votingWindowSchema = z.object({
  opensAt: z.string().datetime(),
  closesAt: z.string().datetime()
});
router.post('/elections/:id/close-nominations', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const election=await client.query("SELECT id,title,status FROM elections WHERE id=$1 FOR UPDATE",[req.params.id]);
    if(!election.rowCount||election.rows[0].status!=='nominations_open'){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Only an election with open nominations can be closed for nominations.'});
    }
    const pending=await client.query("SELECT COUNT(*)::int AS count FROM nominations WHERE election_id=$1 AND eligibility_status='pending'",[req.params.id]);
    if(pending.rows[0].count>0){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Review or reject all pending nominations before closing nominations. Pending nominations: '+pending.rows[0].count});
    }
    await client.query("UPDATE elections SET status='nominations_closed' WHERE id=$1",[req.params.id]);
    const officeResult=await client.query(`SELECT o.id,o.title,
      COUNT(n.id) FILTER (WHERE n.eligibility_status='approved')::int AS approved_count,
      COUNT(n.id) FILTER (WHERE n.eligibility_status='pending')::int AS pending_count
      FROM election_offices o
      LEFT JOIN nominations n ON n.election_id=o.election_id AND n.office_id=o.id
      WHERE o.election_id=$1 GROUP BY o.id,o.title ORDER BY o.title`,[req.params.id]);
    const offices=officeResult.rows.map(o=>({
      id:o.id,title:o.title,approvedCount:o.approved_count,pendingCount:o.pending_count,
      unopposed:o.approved_count===1&&o.pending_count===0
    }));
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'election.nominations_closed','election',$2,$3::jsonb)",
      [req.session.userId,req.params.id,JSON.stringify({unopposedOffices:offices.filter(o=>o.unopposed).map(o=>o.title)})]);
    await client.query('COMMIT');
    res.json({election:election.rows[0],offices,message:'Nominations have closed. Offices with exactly one approved candidate are marked UNOPPOSED.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
router.post('/elections/:id/open-voting', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const p=votingWindowSchema.safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'Provide valid voting opening and closing dates.'});
  if(new Date(p.data.closesAt)<=new Date(p.data.opensAt))return res.status(400).json({error:'Voting must close after it opens.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const election=await client.query("SELECT id,status FROM elections WHERE id=$1 FOR UPDATE",[req.params.id]);
    if(!election.rowCount||election.rows[0].status!=='nominations_closed'){
      await client.query('ROLLBACK');return res.status(409).json({error:'Close nominations before opening voting.'});
    }
    const closeTime=await client.query('SELECT $1::timestamptz>NOW() AS is_future',[p.data.closesAt]);
    if(!closeTime.rows[0].is_future){
      await client.query('ROLLBACK');
      return res.status(400).json({error:'The scheduled voting close time must be in the future.'});
    }
    const check=await client.query(
      `SELECT o.title FROM election_offices o
       WHERE o.election_id=$1 AND NOT EXISTS(
        SELECT 1 FROM nominations n WHERE n.election_id=o.election_id AND n.office_id=o.id AND n.eligibility_status='approved'
       ) LIMIT 1`,[req.params.id]);
    if(check.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Every office must have at least one approved candidate. Missing: '+check.rows[0].title});}
    const snapshot=await client.query(
      `INSERT INTO election_voter_snapshots(election_id,voter_user_id)
       SELECT $1,u.id FROM users u
       JOIN student_profiles sp ON sp.user_id=u.id
       LEFT JOIN election_voter_eligibility ev ON ev.election_id=$1 AND ev.voter_user_id=u.id
       WHERE u.account_status='active' AND COALESCE(ev.eligible,TRUE)=TRUE
       ON CONFLICT(election_id,voter_user_id) DO NOTHING
       RETURNING voter_user_id`,
      [req.params.id]
    );
    if(!snapshot.rowCount){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Voting cannot be scheduled because there are no active eligible student voters.'});
    }
    await client.query("UPDATE elections SET status='voting_open',voting_opens_at=$1,voting_closes_at=$2 WHERE id=$3",
      [p.data.opensAt,p.data.closesAt,req.params.id]);
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id) VALUES($1,'election.voting_opened','election',$2)",[req.session.userId,req.params.id]);
    await client.query('COMMIT');
    res.json({message:'Voting has been scheduled and opened.',opensAt:p.data.opensAt,closesAt:p.data.closesAt});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
const closeVotingSchema = z.object({
  reason: z.string().trim().min(10).max(1000).optional()
});
router.post('/elections/:id/close-voting', requireAdmin(['super_admin','election_admin']), async(req,res,next)=>{
  const parsed=closeVotingSchema.safeParse(req.body||{});
  if(!parsed.success)return res.status(400).json({error:'An early-close reason must contain at least 10 characters.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const election=await client.query(
      "SELECT id,title,voting_closes_at,(voting_closes_at>NOW()) AS before_scheduled_close FROM elections WHERE id=$1 AND status='voting_open' FOR UPDATE",
      [req.params.id]
    );
    if(!election.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'This election is not currently open for voting.'});}
    const early=Boolean(election.rows[0].before_scheduled_close);
    if(early&&!parsed.data.reason){
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Voting cannot be closed before its scheduled end without a documented reason.'});
    }
    await client.query("UPDATE elections SET status='closed' WHERE id=$1",[req.params.id]);
    await client.query(
      "INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'election.voting_closed','election',$2,$3::jsonb)",
      [req.session.userId,req.params.id,JSON.stringify({
        earlyClose:early,
        scheduledCloseAt:election.rows[0].voting_closes_at,
        reason:early?parsed.data.reason:null
      })]
    );
    await client.query('COMMIT');
    res.json({election:{id:election.rows[0].id,title:election.rows[0].title},earlyClose:early,message:'Voting has been closed.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
router.post('/elections/:id/publish-results', requireAdmin(['super_admin','results_officer']), async(req,res,next)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const r=await client.query("UPDATE elections SET status='results_published' WHERE id=$1 AND status='closed' RETURNING id,title",
      [req.params.id]);
    if(!r.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Close voting before publishing results.'});}
    await client.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id) VALUES($1,'election.results_published','election',$2)",[req.session.userId,req.params.id]);
    await client.query('COMMIT');
    res.json({election:r.rows[0],message:'Election results have been published.'});
  }catch(e){await client.query('ROLLBACK');next(e);}finally{client.release();}
});
router.get('/elections', requireAdmin(['super_admin','election_admin','results_officer']), async(req,res,next)=>{
  try{
    const r=await pool.query(`SELECT e.id,e.title,e.status,e.nomination_opens_at,e.nomination_closes_at,e.voting_opens_at,e.voting_closes_at,
      COALESCE((SELECT json_agg(json_build_object(
        'id',o.id,'title',o.title,
        'approvedCount',(SELECT COUNT(*)::int FROM nominations na WHERE na.office_id=o.id AND na.eligibility_status='approved'),
        'pendingCount',(SELECT COUNT(*)::int FROM nominations np WHERE np.office_id=o.id AND np.eligibility_status='pending'),
        'approvedCandidates',COALESCE((SELECT json_agg(json_build_object('name',sp.full_name,'department',sp.department) ORDER BY sp.full_name)
          FROM nominations nc JOIN users uc ON uc.id=nc.candidate_user_id JOIN student_profiles sp ON sp.user_id=uc.id
          WHERE nc.office_id=o.id AND nc.eligibility_status='approved'),'[]'::json),
        'unopposed',(
          (SELECT COUNT(*) FROM nominations nu WHERE nu.office_id=o.id AND nu.eligibility_status='approved')=1
          AND (SELECT COUNT(*) FROM nominations nx WHERE nx.office_id=o.id AND nx.eligibility_status='pending')=0
          AND e.status IN ('nominations_closed','voting_open','closed','results_published')
        )
      ) ORDER BY o.title) FROM election_offices o WHERE o.election_id=e.id),'[]'::json) AS offices
      FROM elections e ORDER BY e.created_at DESC`);
    res.json({elections:r.rows});
  }catch(e){next(e);}
});



// Election-specific voter eligibility administration.
const voterEligibilitySchema = z.object({
  eligible: z.boolean(),
  reason: z.string().trim().min(5).max(1000)
});

router.get('/elections/:id/voters', requireAdmin(['super_admin','election_admin']), async (req,res,next) => {
  const search = String(req.query.search || '').trim().slice(0,100);
  try {
    const election = await pool.query('SELECT id,title,status FROM elections WHERE id=$1',[req.params.id]);
    if (!election.rowCount) return res.status(404).json({error:'Election not found.'});
    const voters = await pool.query(
      `SELECT u.id,u.matric_number,u.account_status,p.full_name,p.department,p.level,
        (u.account_status='active' AND COALESCE(ev.eligible,TRUE)) AS eligible,ev.reason AS eligibility_reason,ev.updated_at AS eligibility_updated_at
       FROM users u
       JOIN student_profiles p ON p.user_id=u.id
       LEFT JOIN election_voter_eligibility ev ON ev.election_id=$1 AND ev.voter_user_id=u.id
       WHERE ($2::text='' OR u.matric_number ILIKE '%'||$2||'%' OR p.full_name ILIKE '%'||$2||'%' OR
         p.department ILIKE '%'||$2||'%' OR p.level ILIKE '%'||$2||'%')
       ORDER BY p.department,p.level,p.full_name LIMIT 300`,
      [req.params.id,search]
    );
    res.json({election:election.rows[0],voters:voters.rows});
  } catch(error) { next(error); }
});

router.put('/elections/:id/voters/:userId/eligibility', requireAdmin(['super_admin','election_admin']), async(req,res,next) => {
  const parsed = voterEligibilitySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({error:'Provide an eligibility decision and a reason of at least five characters.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const election = await client.query('SELECT id,status FROM elections WHERE id=$1 FOR UPDATE',[req.params.id]);
    if (!election.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({error:'Election not found.'});
    }
    if (['voting_open','closed','results_published','cancelled'].includes(election.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Voter eligibility is locked once the voting schedule has been activated.'});
    }
    const student = await client.query(
      'SELECT u.id FROM users u JOIN student_profiles sp ON sp.user_id=u.id WHERE u.id=$1 FOR UPDATE OF u',
      [req.params.userId]
    );
    if (!student.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({error:'Student account not found.'});
    }
    await client.query(
      `INSERT INTO election_voter_eligibility(election_id,voter_user_id,eligible,reason,updated_by,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(election_id,voter_user_id) DO UPDATE
       SET eligible=EXCLUDED.eligible,reason=EXCLUDED.reason,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,
      [req.params.id,req.params.userId,parsed.data.eligible,parsed.data.reason,req.session.userId]
    );
    await client.query(
      `INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
       VALUES($1,$2,'user',$3,$4::jsonb)`,
      [req.session.userId,parsed.data.eligible?'voter.eligibility_granted':'voter.eligibility_revoked',req.params.userId,
        JSON.stringify({electionId:req.params.id,reason:parsed.data.reason})]
    );
    await client.query('COMMIT');
    res.json({message:parsed.data.eligible?'Student is eligible for this election.':'Student has been excluded from this election.'});
  } catch(error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});


router.get('/elections/:id/participation', requireAdmin(['super_admin','election_admin','results_officer']), async(req,res,next) => {
  try {
    const election = await pool.query('SELECT id,title,status FROM elections WHERE id=$1',[req.params.id]);
    if (!election.rowCount) return res.status(404).json({error:'Election not found.'});
    const [totals,departments] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS eligible_voters,
           COUNT(vp.id)::int AS participating_voters
         FROM election_voter_snapshots e
         LEFT JOIN voter_participation vp ON vp.election_id=$1 AND vp.voter_user_id=e.voter_user_id
         WHERE e.election_id=$1`,
        [req.params.id]
      ),
      pool.query(
        `SELECT p.department,COUNT(*)::int AS eligible_voters,COUNT(vp.id)::int AS participating_voters
         FROM election_voter_snapshots e
         JOIN student_profiles p ON p.user_id=e.voter_user_id
         LEFT JOIN voter_participation vp ON vp.election_id=$1 AND vp.voter_user_id=e.voter_user_id
         WHERE e.election_id=$1
         GROUP BY p.department ORDER BY p.department`,
        [req.params.id]
      )
    ]);
    const eligible = totals.rows[0].eligible_voters;
    const participated = totals.rows[0].participating_voters;
    res.json({
      election:election.rows[0],
      eligibleVoters:eligible,
      participatingVoters:participated,
      turnoutPercent:eligible ? Number((participated*100/eligible).toFixed(2)) : 0,
      departments:departments.rows
    });
  } catch(error) { next(error); }
});


export default router;
