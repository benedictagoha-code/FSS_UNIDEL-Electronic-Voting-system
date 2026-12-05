import { test } from 'node:test';
import assert from 'node:assert/strict';
import argon2 from 'argon2';

const enabled = Boolean(process.env.DATABASE_URL);

test('mock election: registration, nomination, payment, eligibility, secret ballot and publication', { skip: !enabled }, async () => {
  process.env.SESSION_SECRET ||= 'test-session-secret-at-least-32-characters-long';
  process.env.OTP_PEPPER ||= 'test-otp-pepper-at-least-32-characters-long';
  process.env.NODE_ENV = 'test';

  const [{ default: app }, { pool }] = await Promise.all([
    import('../src/app.js'),
    import('../src/db.js')
  ]);

  const databaseName = new URL(process.env.DATABASE_URL).pathname.slice(1);
  assert.match(databaseName, /_test$/, 'integration tests may only run against a database whose name ends in _test');

  const tables = [
    'audit_logs','moderation_actions','election_voter_snapshots','election_voter_eligibility','voting_authorisations',
    'ballot_selections','ballots','voter_participation','nomination_documents',
    'nomination_payments','nominations','election_offices','elections',
    'nomination_payment_settings','password_reset_otps','admin_roles','student_profiles','users'
  ];

  let server;
  try {
    await pool.query(`TRUNCATE ${tables.join(',')} RESTART IDENTITY CASCADE`);

    const adminHash = await argon2.hash('Admin-Test-Password-2026', { type: argon2.argon2id });
    const adminResult = await pool.query(
      `INSERT INTO users(matric_number,phone_e164,password_hash)
       VALUES('ADMIN-TEST-001','+2348010000001',$1) RETURNING id`,
      [adminHash]
    );
    const adminId = adminResult.rows[0].id;
    await pool.query(
      `INSERT INTO student_profiles(user_id,full_name,sex,department,level,matric_type)
       VALUES($1,'Test Election Administrator','Male','Psychology','600','matriculation')`,
      [adminId]
    );
    await pool.query(
      "INSERT INTO admin_roles(user_id,role,granted_by) VALUES($1,'super_admin',$1)",
      [adminId]
    );

    server = app.listen(0);
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const crossOrigin = await fetch(base + '/api/auth/register', {
      method: 'POST',
      headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(crossOrigin.status, 403, 'cross-origin state changes must be rejected');

    const fetchMetadataCrossOrigin = await fetch(base + '/api/auth/register', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(fetchMetadataCrossOrigin.status, 403,
      'cross-site browser requests must be rejected even when Origin is absent');

    const sameOrigin = await fetch(base + '/api/auth/register', {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(sameOrigin.status, 400, 'same-origin request should reach input validation');

    function client() {
      let cookie = '';
      return async (path, options = {}) => {
        const headers = { ...(options.body ? { 'content-type':'application/json' } : {}), ...(cookie ? { cookie } : {}), ...options.headers };
        const response = await fetch(base + path, {
          method: options.method || 'GET',
          headers,
          body: options.body ? JSON.stringify(options.body) : undefined,
          redirect: 'manual'
        });
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) cookie = setCookie.split(';')[0];
        const type = response.headers.get('content-type') || '';
        const payload = type.includes('application/json') ? await response.json() : await response.text();
        return { status:response.status, body:payload };
      };
    }

    const admin = client();
    const loginAdmin = await admin('/api/auth/login', {
      method:'POST', body:{ matricNumber:'ADMIN-TEST-001', password:'Admin-Test-Password-2026' }
    });
    assert.equal(loginAdmin.status,200,'administrator should sign in');

    // Faculty administrators are independent identities and do not need student data.
    const facultyHash = await argon2.hash('Faculty-Admin-Password-2026',{type:argon2.argon2id});
    const facultyUser = await pool.query(
      `INSERT INTO users(account_type,email,password_hash)
       VALUES('faculty_admin','dean.test@unidel.edu.ng',$1) RETURNING id`,
      [facultyHash]
    );
    const facultyId = facultyUser.rows[0].id;
    await pool.query(
      `INSERT INTO faculty_admin_profiles(user_id,full_name,title)
       VALUES($1,'Test Faculty Administrator','Dean')`,
      [facultyId]
    );
    const facultyRole = await admin(`/api/admin/administrators/${facultyId}/roles`,{
      method:'POST',body:{role:'moderator'}
    });
    assert.equal(facultyRole.status,200,'super administrator should be able to assign a role to a faculty account');
    const faculty = client();
    const facultyLogin = await faculty('/api/auth/admin/login',{
      method:'POST',body:{email:'DEAN.TEST@UNIDEL.EDU.NG',password:'Faculty-Admin-Password-2026'}
    });
    assert.equal(facultyLogin.status,200,'faculty administrator should sign in with institutional email');
    const facultyMe = await faculty('/api/auth/me');
    assert.equal(facultyMe.status,200,'faculty administrator session should resolve');
    assert.equal(facultyMe.body.user.account_type,'faculty_admin');
    assert.equal(facultyMe.body.user.full_name,'Test Faculty Administrator');
    assert.equal(facultyMe.body.user.matric_number,null,'faculty administrator must not be assigned a student number');
    const facultyAdminMe = await faculty('/api/admin/me');
    assert.equal(facultyAdminMe.status,200,'faculty administrator role should authorise restricted tools');
    assert.deepEqual(facultyAdminMe.body.roles,['moderator']);
    const adminDirectory = await admin('/api/admin/administrators');
    assert.ok(adminDirectory.body.administrators.some(row=>row.id===facultyId && row.account_type==='faculty_admin'),
      'administrator directory should include faculty accounts');

    const createdFaculty = await admin('/api/admin/administrators/faculty',{
      method:'POST',
      body:{
        fullName:'New Faculty Officer',
        email:'officer.created@unidel.edu.ng',
        title:'Faculty Officer',
        password:'Created-Admin-Password-2026',
        role:'finance_admin'
      }
    });
    assert.equal(createdFaculty.status,201,'super administrator should create a faculty account and assign its role');
    const createdFacultyLogin = client();
    const createdFacultySession = await createdFacultyLogin('/api/auth/admin/login',{
      method:'POST',
      body:{email:'officer.created@unidel.edu.ng',password:'Created-Admin-Password-2026'}
    });
    assert.equal(createdFacultySession.status,200,'newly created faculty administrator should be able to sign in');
    const createdFacultyRoles = await createdFacultyLogin('/api/admin/me');
    assert.deepEqual(createdFacultyRoles.body.roles,['finance_admin']);

    const unprofiledAdminCandidate = await pool.query(
      `INSERT INTO users(matric_number,phone_e164,password_hash)
       VALUES('NO-PROFILE-ADMIN-001','+2348010000093',$1) RETURNING id`,
      [await argon2.hash('No-Profile-Password-2026', { type: argon2.argon2id })]
    );
    const cannotGrantRoleWithoutStudentProfile = await admin(
      `/api/admin/administrators/${unprofiledAdminCandidate.rows[0].id}/roles`,
      {method:'POST',body:{role:'moderator'}}
    );
    assert.equal(cannotGrantRoleWithoutStudentProfile.status,404,
      'administrator roles must only be granted to active student accounts');
    const cannotDemoteLastSuperAdmin = await admin(
      `/api/admin/administrators/${adminId}/roles`,
      {method:'POST',body:{role:'election_admin'}}
    );
    assert.equal(cannotDemoteLastSuperAdmin.status,409,
      'the last super administrator must not be demoted through role reassignment');

    // Finance administrators must not inherit election-management or audit powers.
    const financeHash = await argon2.hash('Finance-Test-Password-2026', { type: argon2.argon2id });
    const financeUser = await pool.query(
      `INSERT INTO users(matric_number,phone_e164,password_hash)
       VALUES('FINANCE-TEST-001','+2348010000091',$1) RETURNING id`,
      [financeHash]
    );
    const financeId = financeUser.rows[0].id;
    // Administrator accounts are student accounts on this platform, so this
    // finance officer remains on the voter roll and retains student voting rights.
    await pool.query(
      `INSERT INTO student_profiles(user_id,full_name,sex,department,level,matric_type)
       VALUES($1,'Test Finance Officer','Female','Economics','400','matriculation')`,
      [financeId]
    );
    await pool.query(
      "INSERT INTO admin_roles(user_id,role,granted_by) VALUES($1,'finance_admin',$2)",
      [financeId,adminId]
    );
    const finance = client();
    const financeLogin = await finance('/api/auth/login', {
      method:'POST', body:{ matricNumber:'FINANCE-TEST-001', password:'Finance-Test-Password-2026' }
    });
    assert.equal(financeLogin.status,200,'finance administrator should sign in');
    const financeCannotGrantRoles = await finance(
      `/api/admin/administrators/${financeId}/roles`,
      {method:'POST',body:{role:'super_admin'}}
    );
    assert.equal(financeCannotGrantRoles.status,403,'finance administrators must not grant administrator roles');
    const financeCannotCreateElection = await finance('/api/admin/elections',{method:'POST',body:{title:'Unauthorised election'}});
    assert.equal(financeCannotCreateElection.status,403,'finance role must not create elections');
    const financeCannotReadAudit = await finance('/api/admin/audit-logs');
    assert.equal(financeCannotReadAudit.status,403,'finance role must not read the super-admin audit register');

    const paymentSettingsUpdate = await finance('/api/admin/nomination-payment-settings',{
      method:'PUT',body:{
        bankName:'Zenith Bank',accountName:'FSS Election Account',
        accountNumber:'1234567890',instructions:'Use nomination reference as payment narration.'
      }
    });
    assert.equal(paymentSettingsUpdate.status,200,'finance administrator should configure nomination payment instructions');
    const paymentSettingsAudit = await pool.query(
      `SELECT action,metadata FROM audit_logs WHERE action='nomination_payment_settings.updated' ORDER BY id DESC LIMIT 1`
    );
    assert.equal(paymentSettingsAudit.rows[0].action,'nomination_payment_settings.updated',
      'payment account changes must be audited');
    assert.equal(paymentSettingsAudit.rows[0].metadata.accountNumberLast4,'7890',
      'payment settings audit must record only the account number suffix');
    assert.ok(!JSON.stringify(paymentSettingsAudit.rows[0].metadata).includes('1234567890'),
      'payment settings audit must not store the full bank account number');

    const moderatorHash = await argon2.hash('Moderator-Test-Password-2026', { type: argon2.argon2id });
    const moderatorUser = await pool.query(
      `INSERT INTO users(matric_number,phone_e164,password_hash)
       VALUES('MODERATOR-TEST-001','+2348010000092',$1) RETURNING id`,
      [moderatorHash]
    );
    await pool.query(
      "INSERT INTO admin_roles(user_id,role,granted_by) VALUES($1,'moderator',$2)",
      [moderatorUser.rows[0].id,adminId]
    );
    await pool.query(
      `INSERT INTO student_profiles(user_id,full_name,sex,department,level,matric_type)
       VALUES($1,'Test Moderator','Male','Sociology','300','matriculation')`,
      [moderatorUser.rows[0].id]
    );
    const moderator = client();
    const moderatorLogin = await moderator('/api/auth/login', {
      method:'POST', body:{ matricNumber:'MODERATOR-TEST-001', password:'Moderator-Test-Password-2026' }
    });
    assert.equal(moderatorLogin.status,200,'moderator should sign in');
    const moderatorCannotSuspendFinanceAdmin = await moderator(`/api/admin/users/${financeId}/moderation`, {
      method:'POST',body:{action:'suspend',reason:'Test role boundary restriction.'}
    });
    assert.equal(moderatorCannotSuspendFinanceAdmin.status,403,
      'moderators must not suspend or otherwise moderate administrator accounts');

    const register = async (record) => {
      const response = await fetch(base + '/api/auth/register', {
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(record)
      });
      return { status:response.status, body:await response.json() };
    };
    const candidateReg = await register({
      fullName:'Test Candidate',sex:'Female',department:'Psychology',level:'400',
      matricType:'matriculation',matricNumber:'PSY-TEST-4001',
      phoneNumber:'+2348010000002',password:'Candidate-Test-Password-2026'
    });
    assert.equal(candidateReg.status,201,'candidate self-registration should succeed');
    const excludedReg = await register({
      fullName:'Excluded Test Voter',sex:'Male',department:'Sociology',level:'300',
      matricType:'matriculation',matricNumber:'SOC-TEST-3001',
      phoneNumber:'+2348010000003',password:'Voter-Test-Password-2026'
    });
    assert.equal(excludedReg.status,201,'voter self-registration should succeed');
    const duplicateRegistration = await register({
      fullName:'Duplicate Test Student',sex:'Female',department:'Psychology',level:'400',
      matricType:'matriculation',matricNumber:'PSY-TEST-4001',
      phoneNumber:'+2348010000004',password:'Candidate-Test-Password-2026'
    });
    assert.equal(duplicateRegistration.status,409,'duplicate matriculation numbers must be rejected');

    const electionResponse = await admin('/api/admin/elections', { method:'POST', body:{
      title:'Automated Mock Faculty Election',description:'Non-production integration test'
    }});
    assert.equal(electionResponse.status,201,'admin should create an election');
    const electionId = electionResponse.body.election.id;

    const officeResponse = await admin(`/api/admin/elections/${electionId}/offices`, {
      method:'POST',body:{title:'Mock Faculty President',nominationFeeNaira:1000,seats:1}
    });
    assert.equal(officeResponse.status,201,'admin should create an office');
    const officeId = officeResponse.body.office.id;

    const concurrentOpenNominations = await Promise.all([
      admin(`/api/admin/elections/${electionId}/open-nominations`,{method:'POST',body:{}}),
      admin(`/api/admin/elections/${electionId}/open-nominations`,{method:'POST',body:{}})
    ]);
    assert.equal(concurrentOpenNominations.filter(x=>x.status===200).length,1,
      'only one simultaneous administrator request may open nominations');
    assert.equal(concurrentOpenNominations.filter(x=>x.status===409).length,1,
      'the competing request must observe the already-open election');
    const setupAudit = await pool.query(
      `SELECT action FROM audit_logs
       WHERE (entity_id = $1 OR metadata->>'electionId' = $1::text)
         AND action IN ('election.created','election.office_created')
       ORDER BY action`,
      [electionId]
    );
    assert.deepEqual(setupAudit.rows.map(x=>x.action).sort(),
      ['election.created','election.office_created'].sort(),
      'election and office creation must each have an audit event');
    const lateOfficeEndpoint = await admin(`/api/admin/elections/${electionId}/offices`,{
      method:'POST',body:{title:'Late Endpoint Office',nominationFeeNaira:0,seats:1}
    });
    assert.equal(lateOfficeEndpoint.status,404,
      'the office API must refuse configuration changes after nominations open');
    const openNominations=concurrentOpenNominations.find(x=>x.status===200);
    // Database-level lifecycle guards must reject configuration changes after nominations open.
    await assert.rejects(
      () => pool.query("UPDATE elections SET title='Tampered election title' WHERE id=$1",[electionId]),
      error => error.code === '55000',
      'election title must be immutable after nominations open'
    );
    await assert.rejects(
      () => pool.query(
        "INSERT INTO election_offices(election_id,title,nomination_fee_kobo,seats) VALUES($1,'Late Office',0,1)",
        [electionId]
      ),
      error => error.code === '55000',
      'new offices must not be added after nominations open'
    );
    await assert.rejects(
      () => pool.query("UPDATE elections SET status='results_published' WHERE id=$1",[electionId]),
      error => error.code === '55000',
      'election status must not skip required lifecycle stages'
    );

    const candidate = client();
    const candidateLogin = await candidate('/api/auth/login',{method:'POST',body:{
      matricNumber:'PSY-TEST-4001',password:'Candidate-Test-Password-2026'
    }});
    assert.equal(candidateLogin.status,200,'candidate should sign in');

    const nominationPayload = {
      electionId,officeId,manifesto:'A test manifesto.',
      paymentChannel:'Zenith Bank',transactionReference:'MOCK-PAYMENT-REF-001'
    };
    const simultaneousNominations = await Promise.all([
      candidate('/api/nominations/',{method:'POST',body:nominationPayload}),
      candidate('/api/nominations/',{method:'POST',body:nominationPayload})
    ]);
    assert.equal(simultaneousNominations.filter(x=>x.status===201).length,1,
      'only one simultaneous nomination for the same office may be accepted');
    assert.equal(simultaneousNominations.filter(x=>x.status===409).length,1,
      'the concurrent duplicate nomination must be rejected');
    const nominationResponse = simultaneousNominations.find(x=>x.status===201);
    const nominationId = nominationResponse.body.nomination.id;

    const payments = await admin('/api/admin/nomination-payments');
    assert.equal(payments.status,200);
    const payment = payments.body.payments.find(item => item.nomination_id===nominationId);
    assert.ok(payment,'payment record should be visible to finance administrators');

    await assert.rejects(
      () => pool.query("UPDATE nominations SET eligibility_status='approved' WHERE id=$1",[nominationId]),
      error => error.code==='55000',
      'database must reject candidate approval before payment verification'
    );

    const secondCandidateReg = await register({
      fullName:'Second Test Candidate',sex:'Male',department:'Sociology',level:'400',
      matricType:'matriculation',matricNumber:'SOC-TEST-4002',
      phoneNumber:'+2348010000006',password:'Second-Candidate-Test-Password-2026'
    });
    assert.equal(secondCandidateReg.status,201,'second candidate registration should succeed');
    const reusedPaymentReference = await client();
    const secondCandidateLogin = await reusedPaymentReference('/api/auth/login',{method:'POST',body:{
      matricNumber:'SOC-TEST-4002',password:'Second-Candidate-Test-Password-2026'
    }});
    assert.equal(secondCandidateLogin.status,200,'second candidate should sign in');
    const duplicatePaymentReference = await reusedPaymentReference('/api/nominations/',{
      method:'POST',body:{
        electionId,officeId,manifesto:'A second test manifesto.',
        paymentChannel:'Zenith Bank',transactionReference:'mock-payment-ref-001'
      }
    });
    assert.equal(duplicatePaymentReference.status,409,
      'a payment transaction reference must not be reused for another nomination');
    const nominationPaymentCount = await pool.query(
      'SELECT COUNT(*)::int AS count FROM nomination_payments WHERE transaction_reference ILIKE $1',
      ['MOCK-PAYMENT-REF-001']
    );
    assert.equal(nominationPaymentCount.rows[0].count,1,
      'duplicate payment reference must not create a second payment record');

    const withdrawableNomination = await reusedPaymentReference('/api/nominations/',{
      method:'POST',body:{
        electionId,officeId,manifesto:'A nomination that will be withdrawn.',
        paymentChannel:'Zenith Bank',transactionReference:'MOCK-PAYMENT-REF-WITHDRAW-002'
      }
    });
    assert.equal(withdrawableNomination.status,201,'second candidate should be able to submit a separate nomination');
    const withdrawalId = withdrawableNomination.body.nomination.id;
    const missingWithdrawalReason = await reusedPaymentReference(`/api/nominations/${withdrawalId}/withdraw`,{
      method:'POST',body:{reason:'short'}
    });
    assert.equal(missingWithdrawalReason.status,400,'withdrawal must require a meaningful reason');
    const withdrawal = await reusedPaymentReference(`/api/nominations/${withdrawalId}/withdraw`,{
      method:'POST',body:{reason:'Candidate has decided not to contest this office.'}
    });
    assert.equal(withdrawal.status,200,'candidate should be able to withdraw while nominations are open');
    assert.equal(withdrawal.body.nomination.eligibilityStatus,'withdrawn');
    const retainedWithdrawal = await pool.query(
      `SELECT n.eligibility_status,p.id AS payment_id,al.action,al.metadata
       FROM nominations n JOIN nomination_payments p ON p.nomination_id=n.id
       JOIN audit_logs al ON al.entity_id=n.id AND al.action='nomination.withdrawn'
       WHERE n.id=$1 ORDER BY al.created_at DESC LIMIT 1`,
      [withdrawalId]
    );
    assert.equal(retainedWithdrawal.rows[0].eligibility_status,'withdrawn',
      'withdrawal must be recorded as a status transition, not deletion');
    assert.ok(retainedWithdrawal.rows[0].payment_id,
      'withdrawal must preserve the associated payment record');
    const withdrawnPaymentDecision = await finance(`/api/admin/nomination-payments/${retainedWithdrawal.rows[0].payment_id}/decision`,{
      method:'POST',body:{decision:'verified',reason:'Attempt to verify payment after candidate withdrawal.'}
    });
    assert.equal(withdrawnPaymentDecision.status,409,
      'finance must not newly verify a payment after its nomination has been withdrawn');
    assert.equal(retainedWithdrawal.rows[0].action,'nomination.withdrawn',
      'candidate withdrawal must create an audit event');
    assert.equal(retainedWithdrawal.rows[0].metadata.reason,
      'Candidate has decided not to contest this office.',
      'withdrawal reason must be retained in the audit event');
    const repeatWithdrawal = await reusedPaymentReference(`/api/nominations/${withdrawalId}/withdraw`,{
      method:'POST',body:{reason:'Trying to withdraw a second time.'}
    });
    assert.equal(repeatWithdrawal.status,409,'a withdrawn nomination must not be transitioned again');
    await assert.rejects(
      () => pool.query('DELETE FROM nominations WHERE id=$1',[withdrawalId]),
      error => error.code==='55000',
      'database must reject deletion of nomination history'
    );
    await assert.rejects(
      () => pool.query('DELETE FROM nomination_payments WHERE nomination_id=$1',[withdrawalId]),
      error => error.code==='55000',
      'database must reject deletion of nomination payment history'
    );
    await assert.rejects(
      () => pool.query("UPDATE nomination_payments SET transaction_reference='ALTERED-REFERENCE' WHERE nomination_id=$1",[withdrawalId]),
      error => error.code==='55000',
      'database must reject edits to submitted payment details'
    );
    await assert.rejects(
      () => pool.query("UPDATE nomination_payments SET verified_by=$1,verified_at=NOW() WHERE nomination_id=$2",[adminId,withdrawalId]),
      error => error.code==='55000',
      'database must reject changes to payment review attribution without a status transition'
    );
    await assert.rejects(
      () => pool.query("UPDATE nominations SET manifesto='Altered after submission' WHERE id=$1",[withdrawalId]),
      error => error.code==='55000',
      'database must reject edits to submitted nomination details'
    );

    const simultaneousPaymentDecisions = await Promise.all([
      admin(`/api/admin/nomination-payments/${payment.id}/decision`,{
        method:'POST',body:{decision:'verified',reason:'Mock payment verified for integration test.'}
      }),
      admin(`/api/admin/nomination-payments/${payment.id}/decision`,{
        method:'POST',body:{decision:'verified',reason:'Duplicate concurrent verification test.'}
      })
    ]);
    assert.equal(simultaneousPaymentDecisions.filter(x=>x.status===200).length,1,
      'only one concurrent payment review may be accepted');
    assert.equal(simultaneousPaymentDecisions.filter(x=>x.status===409).length,1,
      'the second payment review must see the completed decision and be rejected');
    const paymentStatus = await pool.query('SELECT verification_status FROM nomination_payments WHERE id=$1',[payment.id]);
    assert.equal(paymentStatus.rows[0].verification_status,'verified',
      'the accepted payment verification must remain authoritative');

    const reversedPaymentDecision = await finance(`/api/admin/nomination-payments/${payment.id}/decision`,{
      method:'POST',body:{decision:'rejected',reason:'Attempt to reverse a completed verification.'}
    });
    assert.equal(reversedPaymentDecision.status,409,
      'a completed payment verification must not be reversed by a later review');

    const nominationDecision = await admin(`/api/admin/nominations/${nominationId}/eligibility`,{
      method:'POST',body:{decision:'approved',reason:'Mock candidate meets test requirements.'}
    });
    assert.equal(nominationDecision.status,200,'election admin should approve paid nomination');

    const excluded = await client();
    const excludedLogin = await excluded('/api/auth/login',{method:'POST',body:{
      matricNumber:'SOC-TEST-3001',password:'Voter-Test-Password-2026'
    }});
    assert.equal(excludedLogin.status,200,'second student should sign in');

    const voterList = await admin(`/api/admin/elections/${electionId}/voters`);
    assert.equal(voterList.status,200,'admin should view election voters');
    const excludedUser = voterList.body.voters.find(v => v.matric_number==='SOC-TEST-3001');
    assert.ok(excludedUser,'registered voter should appear in voter list');

    const excludeResponse = await admin(`/api/admin/elections/${electionId}/voters/${excludedUser.id}/eligibility`,{
      method:'PUT',body:{eligible:false,reason:'Excluded for mock election test.'}
    });
    assert.equal(excludeResponse.status,200,'admin should be able to exclude a voter before voting opens');

    const closeNominations = await admin(`/api/admin/elections/${electionId}/close-nominations`,{method:'POST',body:{}});
    assert.equal(closeNominations.status,200,'nominations should close after all candidates are reviewed');
    assert.equal(closeNominations.body.offices[0].unopposed,true,'single approved candidate should be marked unopposed');

    const now = Date.now();
    const openVoting = await admin(`/api/admin/elections/${electionId}/open-voting`,{
      method:'POST',body:{
        opensAt:new Date(now-60_000).toISOString(),
        closesAt:new Date(now+3_600_000).toISOString()
      }
    });
    assert.equal(openVoting.status,200,'admin should open voting after nominations close');

    const eligibleVotingList = await candidate('/api/voting/open');
    assert.equal(eligibleVotingList.status,200,'eligible voter should be able to list open elections');
    assert.ok(eligibleVotingList.body.elections.some(e => e.id===electionId),
      'only a voter in the frozen snapshot should see this election in the open-voting list');
    const excludedVotingList = await excluded('/api/voting/open');
    assert.equal(excludedVotingList.status,200,'excluded student may request the open-election list');
    assert.ok(!excludedVotingList.body.elections.some(e => e.id===electionId),
      'a student excluded from the frozen voter roll must not see the election as available to vote');

    const lockedEligibility = await admin(`/api/admin/elections/${electionId}/voters/${excludedUser.id}/eligibility`,{
      method:'PUT',body:{eligible:true,reason:'Attempted change after voting started'}
    });
    assert.equal(lockedEligibility.status,409,'voter eligibility must lock after the actual voting start time');

    const excludedBallot = await excluded(`/api/voting/${electionId}/ballot`);
    assert.equal(excludedBallot.status,404,'excluded voter must not retrieve the ballot');
    const excludedAuth = await excluded(`/api/voting/${electionId}/authorise`,{method:'POST',body:{}});
    assert.equal(excludedAuth.status,403,'excluded voter must not receive voting authorisation');

    const ballot = await candidate(`/api/voting/${electionId}/ballot`);
    assert.equal(ballot.status,200,'eligible candidate/student should retrieve ballot');
    const candidateNomination = ballot.body.offices[0].candidates[0].nominationId;
    const authorisation = await candidate(`/api/voting/${electionId}/authorise`,{method:'POST',body:{}});
    assert.equal(authorisation.status,200,'eligible voter should receive a one-time authorisation token');
    assert.equal(authorisation.body.expiresInSeconds,600);

    const ballotPayload = {
      authorisationToken:authorisation.body.authorisationToken,
      selections:[{officeId,nominationIds:[candidateNomination]}]
    };
    // Eligibility and account status are rechecked at submission, not only
    // when the one-time authorisation token is issued.
    await pool.query("UPDATE users SET account_status='suspended' WHERE matric_number='PSY-TEST-4001'");
    const suspendedVoterSubmission = await candidate(`/api/voting/${electionId}/ballot`,{
      method:'POST',body:ballotPayload
    });
    assert.equal(suspendedVoterSubmission.status,403,
      'a suspended student must not submit a ballot even with a previously issued token');
    await pool.query("UPDATE users SET account_status='active' WHERE matric_number='PSY-TEST-4001'");
    const simultaneousBallots = await Promise.all([
      candidate(`/api/voting/${electionId}/ballot`,{method:'POST',body:ballotPayload}),
      candidate(`/api/voting/${electionId}/ballot`,{method:'POST',body:ballotPayload})
    ]);
    assert.equal(simultaneousBallots.filter(x=>x.status===201).length,1,
      'only one simultaneous ballot submission may be accepted for a voter');
    assert.equal(simultaneousBallots.filter(x=>x.status===401).length,1,
      'the second simultaneous submission must find its authorisation consumed');

    const acceptedBallot = await pool.query('SELECT id FROM ballots WHERE election_id=$1 LIMIT 1',[electionId]);
    const acceptedSelection = await pool.query('SELECT id FROM ballot_selections WHERE election_id=$1 LIMIT 1',[electionId]);
    assert.ok(acceptedBallot.rowCount && acceptedSelection.rowCount,'accepted ballot and selection should exist');
    await assert.rejects(
      () => pool.query("UPDATE ballots SET election_id=$1 WHERE id=$2",[electionId,acceptedBallot.rows[0].id]),
      error => error.code === '55000',
      'accepted ballots must not be editable'
    );
    await assert.rejects(
      () => pool.query("DELETE FROM ballot_selections WHERE id=$1",[acceptedSelection.rows[0].id]),
      error => error.code === '55000',
      'accepted vote selections must not be deletable'
    );
    await assert.rejects(
      () => pool.query("DELETE FROM voter_participation WHERE election_id=$1 AND voter_user_id=(SELECT id FROM users WHERE matric_number='PSY-TEST-4001')",[electionId]),
      error => error.code === '55000',
      'voter participation records must not be deletable'
    );

    const duplicateAuth = await candidate(`/api/voting/${electionId}/authorise`,{method:'POST',body:{}});
    assert.equal(duplicateAuth.status,409,'a voter must not receive a second ballot authorisation');

    // An administrator who is also a registered, eligible student retains
    // the same voting rights as any other eligible student.
    const adminBallot = await admin(`/api/voting/${electionId}/ballot`);
    assert.equal(adminBallot.status,200,'administrator with an active student profile should be allowed to vote');
    const adminCandidateId = adminBallot.body.offices[0].candidates[0].nominationId;
    const adminAuthorisation = await admin(`/api/voting/${electionId}/authorise`,{method:'POST',body:{}});
    assert.equal(adminAuthorisation.status,200,'eligible student-administrator should receive voting authorisation');
    const adminCast = await admin(`/api/voting/${electionId}/ballot`,{
      method:'POST',body:{
        authorisationToken:adminAuthorisation.body.authorisationToken,
        selections:[{officeId,nominationIds:[adminCandidateId]}]
      }
    });
    assert.equal(adminCast.status,201,'student-administrator ballot should be accepted');

    const participation = await admin(`/api/admin/elections/${electionId}/participation`);
    assert.equal(participation.status,200,'admin should view aggregate turnout');
    assert.equal(participation.body.eligibleVoters,5,
      'turnout denominator must use the frozen active eligible voter roll');
    assert.ok(participation.body.participatingVoters>=1);
    const voterSnapshot = await pool.query(
      'SELECT COUNT(*)::int AS count FROM election_voter_snapshots WHERE election_id=$1',
      [electionId]
    );
    assert.equal(voterSnapshot.rows[0].count,5,
      'voting opening must snapshot active eligible students and include active student-administrators and the second candidate, while excluding the administratively excluded voter');
    assert.ok(!JSON.stringify(participation.body).includes(candidateNomination),'turnout report must not expose ballot selections');

    const hiddenResults = await candidate(`/api/voting/${electionId}/results`);
    assert.equal(hiddenResults.status,404,'results must remain hidden before publication');

    const unreasonedEarlyClose = await admin(`/api/admin/elections/${electionId}/close-voting`,{method:'POST',body:{}});
    assert.equal(unreasonedEarlyClose.status,409,
      'voting before its scheduled close must require a documented reason');
    const closeVoting = await admin(`/api/admin/elections/${electionId}/close-voting`,{
      method:'POST',body:{reason:'Emergency closure for the integration test.'}
    });
    assert.equal(closeVoting.status,200,'authorised early closure with a reason should succeed');
    assert.equal(closeVoting.body.earlyClose,true,'the API should identify an early closure');
    await assert.rejects(
      () => pool.query('INSERT INTO ballots(election_id) VALUES($1)',[electionId]),
      error => error.code === '55000',
      'database must reject new ballot records after voting closes'
    );
    const earlyCloseAudit = await pool.query(
      `SELECT metadata FROM audit_logs WHERE entity_type='election' AND entity_id=$1 AND action='election.voting_closed' ORDER BY id DESC LIMIT 1`,
      [electionId]
    );
    assert.equal(earlyCloseAudit.rows[0].metadata.earlyClose,true,
      'early closure must be recorded in the audit trail');
    assert.equal(earlyCloseAudit.rows[0].metadata.reason,'Emergency closure for the integration test.',
      'the reason for early closure must be retained in the audit trail');
    const unauthorisedPublish = await candidate(`/api/admin/elections/${electionId}/publish-results`,{method:'POST',body:{}});
    assert.equal(unauthorisedPublish.status,403,'ordinary students must not publish election results');
    const publish = await admin(`/api/admin/elections/${electionId}/publish-results`,{method:'POST',body:{}});
    assert.equal(publish.status,200,'authorised admin should publish results');

    const auditRegister = await admin('/api/admin/audit-logs?limit=100');
    assert.equal(auditRegister.status,200,'super administrator should access the read-only audit register');
    assert.ok(auditRegister.body.logs.some(row=>row.action==='election.results_published'),
      'results publication must appear in the audit register');
    assert.ok(auditRegister.body.logs.some(row=>row.action==='voting.ballot_cast'),
      'ballot participation event should be auditable');
    const ballotAudit = auditRegister.body.logs.find(row=>row.action==='voting.ballot_cast');
    assert.ok(ballotAudit,'accepted ballot should have a participation audit event');
    assert.equal(ballotAudit.entity_type,'election','ballot audit event must identify only the election');
    assert.equal(ballotAudit.entity_id,electionId,'ballot audit event must identify only the election');
    assert.equal(ballotAudit.actor_name,null,'ballot audit event must not identify the voter');
    assert.equal(ballotAudit.actor_matric_number,null,'ballot audit event must not expose the voter matriculation number');
    assert.deepEqual(ballotAudit.metadata,{},'ballot audit event must not contain candidate selections');
    assert.ok(!JSON.stringify(ballotAudit).includes(candidateNomination),
      'ballot audit event must not expose a candidate nomination identifier');
    const candidateAuditAccess = await candidate('/api/admin/audit-logs');
    assert.equal(candidateAuditAccess.status,403,'ordinary students must not access the audit register');
    const protectedAuditRow = await pool.query(
      `SELECT id FROM audit_logs WHERE entity_type='election' AND entity_id=$1 AND action='election.voting_closed' ORDER BY id DESC LIMIT 1`,
      [electionId]
    );
    await assert.rejects(
      pool.query('UPDATE audit_logs SET action=$1 WHERE id=$2',['tampered.audit.event',protectedAuditRow.rows[0].id]),
      error=>error.code==='55000',
      'database must reject modification of existing audit events'
    );
    await assert.rejects(
      pool.query('DELETE FROM audit_logs WHERE id=$1',[protectedAuditRow.rows[0].id]),
      error=>error.code==='55000',
      'database must reject deletion of existing audit events'
    );

    const results = await candidate(`/api/voting/${electionId}/results`);
    assert.equal(results.status,200,'published results should become visible');
    assert.equal(results.body.totalVoters,2,'results should report both the student and eligible student-administrator participation records');
    assert.equal(results.body.integrity.status,'verified','published results should expose a successful ballot-to-participation reconciliation');
    assert.equal(results.body.integrity.totalBallots,2,'published reconciliation should count both accepted ballots');
    assert.equal(results.body.integrity.participationRecords,2,'published reconciliation should match both participation records');
    assert.equal(results.body.integrity.totalSelections,2,'published reconciliation should report the accepted candidate selections');
    assert.equal(results.body.results[0].votes,2,'published tally should count both accepted selections');

    const ballotSchema = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name='ballots'`
    );
    assert.ok(!ballotSchema.rows.some(row=>row.column_name==='voter_user_id'),'ballot table must not store voter identity');

    const ballotSelectionSchema = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name='ballot_selections'`
    );
    assert.ok(!ballotSelectionSchema.rows.some(row=>row.column_name==='voter_user_id'),'ballot selections must not store voter identity');

    const secondElection = await admin('/api/admin/elections',{method:'POST',body:{
      title:'Second Mock Election for Constraint Test',description:'Cross-election reference rejection test'
    }});
    assert.equal(secondElection.status,201);
    const secondOffice = await admin(`/api/admin/elections/${secondElection.body.election.id}/offices`,{
      method:'POST',body:{title:'Second Mock Office',nominationFeeNaira:0,seats:1}
    });
    assert.equal(secondOffice.status,201);
    const ballotRow = await pool.query('SELECT id FROM ballots WHERE election_id=$1',[electionId]);
    await assert.rejects(
      pool.query(
        `INSERT INTO ballot_selections(ballot_id,election_id,office_id,candidate_nomination_id)
         VALUES($1,$2,$3,$4)`,
        [ballotRow.rows[0].id,secondElection.body.election.id,secondOffice.body.office.id,nominationId]
      ),
      error => error.code==='23503',
      'database must reject a ballot selection tied to another election'
    );

    // Existing sessions must not retain privileged access after account suspension.
    await pool.query("UPDATE users SET account_status='suspended' WHERE id=$1",[adminId]);
    const suspendedAdminAccess = await admin('/api/admin/me');
    assert.equal(suspendedAdminAccess.status,403,'suspended administrator must immediately lose privileged route access');
    await pool.query("UPDATE users SET account_status='active' WHERE id=$1",[adminId]);
    const restoredAdminAccess = await admin('/api/admin/me');
    assert.equal(restoredAdminAccess.status,200,'restored administrator should regain privileged access');
    await pool.query("UPDATE users SET account_status='deactivated' WHERE id=$1",[adminId]);
    const deactivatedAdminAccess = await admin('/api/admin/me');
    assert.equal(deactivatedAdminAccess.status,403,'deactivated administrator must immediately lose privileged route access');
    await pool.query("UPDATE users SET account_status='active' WHERE id=$1",[adminId]);
    const reactivatedAdminAccess = await admin('/api/admin/me');
    assert.equal(reactivatedAdminAccess.status,200,'reactivated administrator should regain privileged access');

    // Concurrent attempts to demote both super administrators must not remove
    // the final super-admin safeguard.
    const secondAdminHash = await argon2.hash('Second-Admin-Test-Password-2026',{type:argon2.argon2id});
    const secondAdmin = await pool.query(
      `INSERT INTO users(matric_number,phone_e164,password_hash)
       VALUES('ADMIN-TEST-002','+2348010000005',$1) RETURNING id`,
      [secondAdminHash]
    );
    const secondAdminId = secondAdmin.rows[0].id;
    await pool.query(
      `INSERT INTO student_profiles(user_id,full_name,sex,department,level,matric_type)
       VALUES($1,'Second Test Administrator','Female','Sociology','500','matriculation')`,
      [secondAdminId]
    );
    await pool.query(
      "INSERT INTO admin_roles(user_id,role,granted_by) VALUES($1,'super_admin',$2)",
      [secondAdminId,adminId]
    );
    const concurrentDemotions = await Promise.all([
      admin(`/api/admin/administrators/${adminId}/roles`,{method:'POST',body:{role:'moderator'}}),
      admin(`/api/admin/administrators/${secondAdminId}/roles`,{method:'POST',body:{role:'moderator'}})
    ]);
    assert.equal(concurrentDemotions.filter(x=>x.status===200).length,1,
      'only one of two concurrent super-admin demotions may succeed');
    const remainingSuperAdmins = await pool.query(
      "SELECT COUNT(*)::int AS count FROM admin_roles WHERE role='super_admin'"
    );
    assert.equal(remainingSuperAdmins.rows[0].count,1,
      'concurrent role changes must preserve exactly one super administrator');

  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await pool.query(`TRUNCATE ${tables.join(',')} RESTART IDENTITY CASCADE`);
    await pool.end();
  }
});
