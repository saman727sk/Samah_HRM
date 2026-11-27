import { createHash, randomBytes } from 'node:crypto';
import { identity } from '../auth/identity.js';
import { PRODUCT_NAME } from '../lib/product.js';
import { audit } from '../lib/audit.js';
import { isYmd } from '../lib/dates.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { validateCustomFields } from './customFields.js';
import { assertCanView, assertInTenant, can, isHr, isManager, isSystem, reportIds, requireHr } from './access.js';
import { assertWithinLimit } from './billing.js';
import { normalizeModuleAccess } from './features.js';

/** Reference columns and the tenant table each must point into. */
const REFERENCES = {
  department_id: ['departments', 'department'], role_id: ['roles', 'role'], employment_type_id: ['employment_types', 'employment type'],
  manager_id: ['employees', 'manager'], shift_id: ['shifts', 'shift'], location_id: ['locations', 'office location'],
  holiday_calendar_id: ['holiday_calendars', 'holiday calendar'],
};

async function assertReferences(ctx, data) {
  for (const [column, [table, label]] of Object.entries(REFERENCES)) {
    if (data[column]) await assertInTenant(ctx, table, data[column], label);
  }
}

const EDITABLE = ['employee_code', 'full_name', 'email', 'phone', 'department_id', 'role_id', 'employment_type_id', 'manager_id',
  'shift_id', 'location_id', 'holiday_calendar_id', 'joining_date', 'probation_end_date', 'exit_date', 'status', 'custom_fields', 'module_access'];

/** Picks the editable fields; module_access is checked and stored as JSON text (a JS array would become a SQL array). */
function editable(input) {
  const data = Object.fromEntries(EDITABLE.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
  if ('module_access' in data) {
    const list = normalizeModuleAccess(data.module_access);
    data.module_access = list == null ? null : JSON.stringify(list);
  }
  return data;
}

export async function getEmployee(ctx, id, { check = true } = {}) {
  if (check) await assertCanView(ctx, id);
  const e = await ctx.db.one('select * from employees where id = $1 and tenant_id = $2', [id, ctx.tenant.id]);
  if (!e) throw notFound('Employee');
  return e;
}

export async function listEmployees(ctx, { departmentId, status = 'active' } = {}) {
  let ids = null;
  if (!isHr(ctx) && !isSystem(ctx) && !can(ctx, 'payroll')) {
    ids = [ctx.actor.employeeId].filter(Boolean);
    if (isManager(ctx) && ctx.actor.employeeId) ids.push(...(await reportIds(ctx, ctx.actor.employeeId)));
  }
  const { rows } = await ctx.db.query(
    `select e.*, d.name as department_name, r.name as role_name, m.full_name as manager_name, u.access_level, u.email as login_email
       from employees e
       left join users u on u.id = e.user_id and u.tenant_id = e.tenant_id
       left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
       left join roles r on r.id = e.role_id and r.tenant_id = e.tenant_id
       left join employees m on m.id = e.manager_id and m.tenant_id = e.tenant_id
      where e.tenant_id = $1 and ($2::uuid[] is null or e.id = any($2)) and ($3::uuid is null or e.department_id = $3)
        and ($4::text is null or e.status = $4)
      order by e.full_name`, [ctx.tenant.id, ids, departmentId ?? null, status === 'all' ? null : status]);
  return rows;
}

/** Employees a setting scope applies to (used by previews / post-publish jobs). */
export async function employeesInScope(ctx, scopeType, scopeId) {
  const column = { company: null, department: 'department_id', employment_type: 'employment_type_id', role: 'role_id', employee: 'id' }[scopeType];
  const { rows } = await ctx.db.query(
    `select e.*, d.name as department_name from employees e left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
      where e.tenant_id = $1 and e.status = 'active' ${column ? `and e.${column} = $2` : ''} order by e.full_name`,
    column ? [ctx.tenant.id, scopeId] : [ctx.tenant.id]);
  return rows;
}

/**
 * Next employee code, following the company's existing pattern: the most
 * used prefix with the highest number + 1, keeping the zero padding
 * (E012 -> E013, TX-0099 -> TX-0100). Starts at E001.
 */
export async function nextEmployeeCode(ctx, db = ctx.db) {
  const { rows } = await db.query('select employee_code from employees where tenant_id = $1', [ctx.tenant.id]);
  const groups = new Map();
  for (const { employee_code: code } of rows) {
    const m = /^(.*?)(\d+)$/.exec(code ?? '');
    if (!m) continue;
    const g = groups.get(m[1]) ?? { count: 0, max: 0, width: 0 };
    g.count += 1;
    g.max = Math.max(g.max, Number(m[2]));
    g.width = Math.max(g.width, m[2].length);
    groups.set(m[1], g);
  }
  if (!groups.size) return 'E001';
  const [prefix, g] = [...groups.entries()].sort((a, b) => b[1].count - a[1].count || b[1].max - a[1].max)[0];
  const taken = new Set(rows.map((r) => r.employee_code));
  let n = g.max + 1;
  while (taken.has(`${prefix}${String(n).padStart(g.width, '0')}`)) n += 1;
  return `${prefix}${String(n).padStart(g.width, '0')}`;
}

function validateEmployee(e) {
  const errors = [];
  if (!e.full_name?.trim()) errors.push('Full name is required.');
  if (!e.employee_code?.trim()) errors.push('Employee code is required.');
  if (!isYmd(e.joining_date)) errors.push('Joining date must be a date.');
  if (e.probation_end_date && e.probation_end_date < e.joining_date) errors.push('Probation end cannot be before the joining date.');
  if (e.exit_date && e.exit_date < e.joining_date) errors.push('Exit date cannot be before the joining date.');
  if (errors.length) throw badRequest('employee_invalid', errors.join(' '), { details: { errors } });
}

const LOGIN_LEVELS = ['employee', 'manager', 'hr_admin'];

/**
 * Creates the sign-in account for an employee: a bcrypt hash locally, or a
 * Firebase Authentication user (the password never touches our database).
 * `created` collects Firebase UIDs so they can be removed if the transaction fails.
 * `existing` ({ passwordHash, firebaseUid }) is an account made earlier (verified sign-up).
 */
async function createLogin(db, ctx, { email, password, accessLevel = 'employee' }, displayName, created, existing = null) {
  if (!email?.includes('@')) throw badRequest('login_invalid', 'Enter a valid email for the login.');
  if (!existing && (!password || password.length < 8)) throw badRequest('login_invalid', 'The password must be at least 8 characters.');
  if (!LOGIN_LEVELS.includes(accessLevel)) throw badRequest('login_invalid', `Access level must be one of: ${LOGIN_LEVELS.join(', ')}.`);
  if (accessLevel === 'hr_admin') await assertWithinLimit({ ...ctx, db }, 'admins');
  await assertEmailFree(db, email, ctx.tenant.id);
  const account = existing ?? await identity().createAccount({ email: email.toLowerCase(), password, displayName });
  if (account.firebaseUid && !existing) created.push(account.firebaseUid);
  try {
    return await db.one('insert into users (tenant_id, email, password_hash, firebase_uid, access_level) values ($1, $2, $3, $4, $5) returning id',
      [ctx.tenant.id, email.toLowerCase(), account.passwordHash, account.firebaseUid, accessLevel]);
  } catch (err) {
    if (err.code === '23505') throw conflict('login_exists', 'This company already has a login with this email.');
    throw err;
  }
}

/**
 * Which emails can't get a login in `tenantId`: one already used in that
 * company, or a super admin's (the software owner signs in without choosing
 * a company). Other companies may use the same email: each is a separate
 * account with its own password. Firebase mode has one Firebase account per
 * email, so there an email can belong to one login only.
 */
export async function emailTaken(db, email, tenantId) {
  const row = await db.one(
    `select bool_or(tenant_id = $2) as company, bool_or(access_level = 'super_admin') as owner, count(*)::int as n
       from users where lower(email) = lower($1)`, [email, tenantId ?? null]);
  if (row.company) return 'company';
  if (row.owner) return 'owner';
  if (identity().name === 'firebase' && row.n > 0) return 'firebase';
  return null;
}

export async function assertEmailFree(db, email, tenantId) {
  const taken = await emailTaken(db, email, tenantId);
  if (taken) {
    throw conflict('login_exists', {
      company: 'This company already has a login with this email.',
      owner: 'This email is reserved for the platform owner. Use another email.',
      firebase: 'A login with this email already exists (with Firebase sign-in an email can have one login only).',
    }[taken]);
  }
}

/** `account`: internal only (never from a request body), see createLogin. */
export async function createEmployee(ctx, input, { account = null } = {}) {
  requireHr(ctx);
  const data = editable(input);
  if (!data.employee_code?.trim()) data.employee_code = await nextEmployeeCode(ctx); // left empty: generate it
  validateEmployee(data);
  await assertReferences(ctx, data);
  if ((data.status ?? 'active') === 'active') await assertWithinLimit(ctx, 'employees');
  await validateCustomFields(ctx, 'employee', data.custom_fields);
  const createdUids = [];
  return ctx.db.tx(async (db) => {
    if (input.login) data.user_id = (await createLogin(db, ctx, input.login, data.full_name, createdUids, account)).id;
    const cols = Object.keys(data);
    let row;
    try {
      row = await db.one(
        `insert into employees (tenant_id, ${cols.join(', ')}) values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) returning *`,
        [ctx.tenant.id, ...cols.map((c) => data[c])]);
    } catch (err) {
      if (err.code === '23505') throw conflict('duplicate', 'An employee with this code already exists.');
      throw err;
    }
    await audit(db, ctx, { action: 'employee.created', entityType: 'employee', entityId: row.id, newValue: row, meta: { login: !!input.login } });
    return row;
  }).catch(async (err) => {
    for (const uid of createdUids) await identity().removeAccount(uid); // don't leave an orphan Firebase user
    throw err;
  });
}

export async function updateEmployee(ctx, id, input) {
  requireHr(ctx);
  const before = await getEmployee(ctx, id);
  const data = editable(input);
  validateEmployee({ ...before, ...data });
  await assertReferences(ctx, data);
  if (data.status === 'active' && before.status !== 'active') await assertWithinLimit(ctx, 'employees');
  if (data.custom_fields) await validateCustomFields(ctx, 'employee', data.custom_fields);
  if (data.manager_id === id) throw badRequest('employee_invalid', 'An employee cannot be their own manager.');
  if (data.manager_id && (await reportIds(ctx, id)).includes(data.manager_id)) {
    throw badRequest('employee_invalid', 'That person reports to this employee, so they cannot be their manager (it would create a loop).');
  }
  const cols = Object.keys(data);
  if (!cols.length) return before;
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `update employees set ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = now()
        where id = $1 and tenant_id = $2 returning *`, [id, ctx.tenant.id, ...cols.map((c) => data[c])]);
    // Their email is also the one they sign in with: changing it on the record changes the login too.
    if (row.user_id && data.email && 'email' in data) {
      const next = data.email.trim().toLowerCase();
      const u = await db.one('select email, firebase_uid from users where id = $1 and tenant_id = $2', [row.user_id, ctx.tenant.id]);
      if (u && u.email.toLowerCase() !== next) {
        await assertEmailFree(db, next, ctx.tenant.id);
        await db.query('update users set email = $2 where id = $1', [row.user_id, next]);
        if (u.firebase_uid) await identity().updateAccount(u.firebase_uid, { email: next });
        await audit(db, ctx, { action: 'login.email_changed', entityType: 'employee', entityId: id, oldValue: { email: u.email }, newValue: { email: next } });
      }
    }
    // Deactivating / exiting an employee also disables their sign-in.
    if (row.user_id && data.status) {
      const u = await db.one('update users set is_active = $2 where id = $1 and tenant_id = $3 returning firebase_uid',
        [row.user_id, row.status === 'active', ctx.tenant.id]);
      await identity().setDisabled(u?.firebase_uid, row.status !== 'active');
    }
    await audit(db, ctx, { action: 'employee.updated', entityType: 'employee', entityId: id, oldValue: before, newValue: row });
    return row;
  });
}

/** Records that make up an employee's history: someone with any of these is set to Exited instead of deleted. */
const HISTORY = [
  ['attendance_events', 'attendance records'], ['attendance_corrections', 'attendance corrections'], ['leave_requests', 'leave requests'],
  ['wfh_requests', 'work-from-home requests'], ['payroll_items', 'payroll entries'], ['payslips', 'payslips'], ['loans', 'loans'],
  ['overtime_claims', 'overtime claims'], ['work_logs', 'daily task logs'], ['support_tickets', 'help desk requests'], ['assigned_tasks', 'assigned tasks'],
];

/**
 * Deletes an employee added by mistake (a duplicate, a wrong import row), with their login.
 * Refused when they have history (attendance, requests, payroll...) or people report to them:
 * those must be kept, so HR sets the status to Exited instead (keeps the records, stops the sign-in).
 * Their own set-up rows (salary structure, bank details, devices, WFH overrides, automatic leave
 * balances) are deleted with them; anything else that names their login keeps the row without the name.
 */
export async function deleteEmployee(ctx, id) {
  requireHr(ctx);
  const emp = await getEmployee(ctx, id);
  if (emp.user_id && emp.user_id === ctx.actor?.userId) throw conflict('delete_self', "You can't delete yourself.");
  const found = [];
  for (const [table, label] of HISTORY) {
    const { n } = await ctx.db.one(`select count(*)::int as n from ${table} where tenant_id = $1 and employee_id = $2`, [ctx.tenant.id, id]);
    if (n) found.push(`${n} ${label}`);
  }
  if (found.length) {
    throw conflict('employee_has_history', `${emp.full_name} has ${found.join(', ')}, so they can't be deleted (payroll and reports need them). ` +
      'Set their status to Exited instead: their records are kept and they can no longer sign in.', { details: { history: found } });
  }
  const { n: reports } = await ctx.db.one('select count(*)::int as n from employees where tenant_id = $1 and manager_id = $2', [ctx.tenant.id, id]);
  if (reports) throw conflict('employee_is_manager', `${reports} ${reports === 1 ? 'person reports' : 'people report'} to ${emp.full_name}. Give them another manager first.`);

  const firebaseUid = await ctx.db.tx(async (db) => {
    await db.query(`select set_config('hrm.deleting_employee', $1, true)`, [id]);
    await db.query(`delete from salary_structure_lines where tenant_id = $1 and structure_id in (select id from salary_structures where tenant_id = $1 and employee_id = $2)`, [ctx.tenant.id, id]);
    for (const table of ['salary_structures', 'employee_payment_details', 'employee_devices', 'wfh_overrides', 'leave_ledger', 'rota_entries',
      'compliance_documents', 'policy_acknowledgements', 'training_records']) {
      await db.query(`delete from ${table} where tenant_id = $1 and employee_id = $2`, [ctx.tenant.id, id]);
    }
    await db.query('update approval_tasks set approver_employee_id = null where tenant_id = $1 and approver_employee_id = $2', [ctx.tenant.id, id]);
    await db.query('delete from employees where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    let uid = null;
    if (emp.user_id) {
      const user = await db.one('select firebase_uid from users where id = $1 and tenant_id = $2', [emp.user_id, ctx.tenant.id]);
      uid = user?.firebase_uid ?? null;
      // Rows that only name them ("created by", "decided by") are kept without the name.
      const { rows: refs } = await db.query(
        `select c.conrelid::regclass::text as tbl, a.attname as col from pg_constraint c
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
          where c.contype = 'f' and c.confrelid = 'users'::regclass and array_length(c.conkey, 1) = 1 and not a.attnotnull`);
      for (const r of refs) {
        if (r.tbl === 'audit_log') continue; // append-only history: kept as it is (the id no longer resolves to a name)
        await db.query(`update ${r.tbl} set ${r.col} = null where ${r.col} = $1`, [emp.user_id]);
      }
      for (const table of ['notifications', 'consents', 'password_resets', 'login_challenges']) {
        await db.query(`delete from ${table} where user_id = $1`, [emp.user_id]);
      }
      if (await db.one('select 1 from audit_log where actor_user_id = $1 limit 1', [emp.user_id])) {
        // The audit log names this login and can't be rewritten: retire the login instead of deleting it.
        // It can never sign in again, and its email is freed for someone else.
        await db.query(`update users set is_active = false, email = $2, password_hash = null, firebase_uid = null,
                               password_changed_at = now(), session_version = session_version + 1 where id = $1`,
          [emp.user_id, `deleted-${emp.user_id}@deleted.invalid`]);
      } else {
        await db.query('delete from users where id = $1 and tenant_id = $2', [emp.user_id, ctx.tenant.id]);
      }
    }
    await audit(db, ctx, { action: 'employee.deleted', entityType: 'employee', entityId: id,
      oldValue: { employee_code: emp.employee_code, full_name: emp.full_name, email: emp.email, had_login: !!emp.user_id } });
    return uid;
  });
  if (firebaseUid) await identity().removeAccount(firebaseUid);
  return { deleted: true, name: emp.full_name };
}

const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Gives an existing employee (added without one, e.g. by an import) a login.
 * input: { email? (default: their work email), accessLevel = 'employee', password?, sendInvite = false }
 *   password    set by HR, who passes it on to the person (no email is sent)
 *   sendInvite  instead email them a link to choose their own password (needs ctx.mailer / ctx.appUrl)
 * Returns { userId, email, invited, inviteFailed }.
 */
export async function addLogin(ctx, id, { email, accessLevel = 'employee', password, sendInvite = false } = {}) {
  requireHr(ctx);
  const emp = await getEmployee(ctx, id);
  if (emp.user_id) throw conflict('login_exists', `${emp.full_name} already has a login.`);
  if (emp.status !== 'active') throw conflict('not_active', `${emp.full_name} is not active, so they can't get a login.`);
  const address = String(email ?? emp.email ?? '').trim().toLowerCase();
  if (!address) throw badRequest('login_invalid', `${emp.full_name} has no email. Enter the email they will sign in with.`);
  if (!sendInvite && !password) throw badRequest('login_invalid', 'Set a password for them (at least 8 characters).');
  if (password && String(password).length < 8) throw badRequest('login_invalid', 'The password must be at least 8 characters.');
  const createdUids = [];
  let token = null;
  const userId = await ctx.db.tx(async (db) => {
    const u = await createLogin(db, ctx, { email: address, password: password || randomBytes(18).toString('base64url'), accessLevel }, emp.full_name, createdUids);
    await db.query('update employees set user_id = $2, email = coalesce(email, $3), updated_at = now() where id = $1 and tenant_id = $4',
      [id, u.id, address, ctx.tenant.id]);
    const { password_hash } = await db.one('select password_hash from users where id = $1', [u.id]);
    if (password_hash && sendInvite) {
      token = randomBytes(32).toString('base64url');
      await db.query('insert into password_resets (user_id, token_hash, expires_at) values ($1, $2, $3)',
        [u.id, createHash('sha256').update(token).digest('hex'), new Date(ctx.clock.now().getTime() + INVITE_TTL_MS)]);
    }
    await audit(db, ctx, { action: 'employee.login_added', entityType: 'employee', entityId: id, meta: { email: address, accessLevel, invite: !!sendInvite } });
    return u.id;
  }).catch(async (err) => {
    for (const uid of createdUids) await identity().removeAccount(uid);
    throw err;
  });
  let invited = false;
  let inviteFailed = false;
  if (token && ctx.mailer) {
    try {
      await ctx.mailer.send({ to: address, subject: `Your ${PRODUCT_NAME} account at ${ctx.tenant.name}`,
        text: `Hello ${emp.full_name},\n\n${ctx.tenant.name} has given you a ${PRODUCT_NAME} login, where you check in, apply for leave, see your tasks and payslips.\n\n` +
          `Open this link to choose your password:\n\n${ctx.appUrl}/#/reset?token=${token}\n\n` +
          `The link works once and expires in 7 days. After that, use "Forgot password" on the sign-in page with ${address}.\n\n${PRODUCT_NAME}` });
      invited = true;
    } catch { inviteFailed = true; }
  }
  return { userId, email: address, invited, inviteFailed };
}

/**
 * Gives every active employee without a login an Employee-level login (only their own data) and
 * emails each a link to choose their password. People without an email are listed, not changed.
 * Returns { created, invited, inviteFailed, noEmail: [names], failed: [{ name, reason }] }.
 */
export async function addMissingLogins(ctx, { password, sendInvite = false } = {}) {
  requireHr(ctx);
  if (!sendInvite && (!password || String(password).length < 8)) {
    throw badRequest('login_invalid', 'Set a starting password for everyone (at least 8 characters). Each person can change it after signing in.');
  }
  const { rows } = await ctx.db.query(
    `select id, full_name, email from employees where tenant_id = $1 and status = 'active' and user_id is null order by full_name`, [ctx.tenant.id]);
  const out = { created: 0, invited: 0, inviteFailed: 0, noEmail: [], failed: [] };
  for (const e of rows) {
    if (!e.email?.trim()) { out.noEmail.push(e.full_name); continue; }
    try {
      const r = await addLogin(ctx, e.id, { email: e.email, accessLevel: 'employee', password, sendInvite });
      out.created += 1;
      if (r.invited) out.invited += 1;
      if (r.inviteFailed) out.inviteFailed += 1;
    } catch (err) {
      out.failed.push({ name: e.full_name, reason: err.message });
    }
  }
  return out;
}

/** HR sets a new password for someone's login (e.g. they forgot it). Their open sessions end. */
export async function setLoginPassword(ctx, id, { password } = {}) {
  requireHr(ctx);
  const emp = await getEmployee(ctx, id);
  if (!emp.user_id) throw conflict('no_login', `${emp.full_name} has no login yet. Create one first.`);
  if (emp.user_id === ctx.actor?.userId) throw badRequest('own_password', 'Change your own password from the menu under your name.');
  if (!password || String(password).length < 8) throw badRequest('login_invalid', 'The password must be at least 8 characters.');
  await ctx.db.tx(async (db) => {
    const u = await db.one('select id, firebase_uid from users where id = $1 and tenant_id = $2', [emp.user_id, ctx.tenant.id]);
    const account = u.firebase_uid ? { passwordHash: null } : await identity().createAccount({ password });
    await db.query(`update users set password_hash = coalesce($2, password_hash), password_changed_at = now(),
                           session_version = session_version + 1 where id = $1`, [u.id, account.passwordHash]);
    if (u.firebase_uid) await identity().updateAccount(u.firebase_uid, { password });
    await audit(db, ctx, { action: 'employee.password_set', entityType: 'employee', entityId: id });
  });
  return { ok: true };
}
