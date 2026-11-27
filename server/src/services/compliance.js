/**
 * Compliance: the papers, policies, legal deadlines and trainings a company has to keep up to date.
 *
 *   documents    employees' papers with an expiry date (CNIC, passport, visa, contract...)
 *   policies     company policies everyone reads and accepts; a changed policy can ask everyone again
 *   obligations  statutory deadlines (EOBI, social security, tax returns, licences...), repeating ones
 *                get their next due date when they are completed
 *   trainings    mandatory trainings and who completed them, valid for a number of months
 *
 * Who sees what (the "scope"):
 *   hr_admin  manages everything for the whole company
 *   manager   sees the documents, policy acceptance and trainings of their reporting line (read only)
 *   employee  sees their own documents and trainings and accepts policies
 * Statutory obligations are company matters: HR only.
 *
 * Reminders (sendComplianceReminders, once a day after REMINDER_TIME): a person is told when their
 * document or training expires in 30 days, in 7 days and on the day; HR gets one list of everything
 * that reached such a point that day, plus obligations due in 7 days, tomorrow, today or overdue since yesterday.
 */
import { audit } from '../lib/audit.js';
import { tenantToday } from '../lib/clock.js';
import { addDays, addMonths, diffDays, isYmd, localTime } from '../lib/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { assertInTenant, isHr, isManager, isSystem, reportIds, requireHr } from './access.js';
import { isEnabled, requireModule } from './features.js';
import { hrUserIds, notify, userOfEmployee } from './notifications.js';

export const DOC_TYPES = {
  cnic: 'CNIC / national ID', passport: 'Passport', visa: 'Visa', work_permit: 'Work permit',
  driving_license: 'Driving licence', contract: 'Employment contract', medical: 'Medical certificate', other: 'Other document',
};
export const CATEGORIES = {
  eobi: 'EOBI', social_security: 'Social security', income_tax: 'Income tax', sales_tax: 'Sales tax',
  labour: 'Labour law', license: 'Licence / registration', other: 'Other',
};
export const FREQUENCIES = { once: 0, monthly: 1, quarterly: 3, yearly: 12 };
/** Documents and trainings within this many days of expiry are "expiring". */
export const WARN_DAYS = 30;
/** Obligations due within this many days are "due soon". */
export const DUE_SOON_DAYS = 14;
export const REMINDER_TIME = '08:00';
const PERSON_MILESTONES = [30, 7, 0];
const OBLIGATION_MILESTONES = [7, 1, 0, -1];

const MODULE = 'compliance';
const clean = (s) => (typeof s === 'string' ? s.trim() : '');
const optional = (s) => clean(s) || null;
const catchUuid = (err) => { if (err.code === '22P02') return null; throw err; };

/** 'valid' | 'expiring' | 'expired' for an expiry date (null = never expires). */
export function expiryStatus(expiresOn, today) {
  if (!expiresOn) return 'valid';
  if (expiresOn < today) return 'expired';
  if (expiresOn <= addDays(today, WARN_DAYS)) return 'expiring';
  return 'valid';
}

const whenText = (days) => (days < 0 ? `expired ${-days} ${-days === 1 ? 'day' : 'days'} ago` : days === 0 ? 'expires today'
  : `expires in ${days} ${days === 1 ? 'day' : 'days'}`);

async function actorName(ctx) {
  if (!ctx.actor?.employeeId) return 'HR';
  return (await ctx.db.one('select full_name from employees where id = $1', [ctx.actor.employeeId]))?.full_name ?? 'HR';
}

/* ----------------------------------------------------------------- scope */

/** Who the signed-in person may see. 'company' (HR), 'team' (manager, or HR = company) or 'me'. */
export function defaultScope(ctx) {
  if (isHr(ctx) || isSystem(ctx)) return 'company';
  if (isManager(ctx)) return 'team';
  return 'me';
}

/**
 * Employee ids in a scope, or null for the whole company.
 * Asking for more than you may see is refused (an employee can't ask for 'team').
 */
async function scopeIds(ctx, scope = defaultScope(ctx)) {
  if (scope === 'company') {
    if (!isHr(ctx) && !isSystem(ctx)) throw forbidden('Only HR can see compliance for the whole company.');
    return null;
  }
  if (scope === 'team') {
    if (isHr(ctx) || isSystem(ctx)) return null;
    if (!isManager(ctx) || !ctx.actor?.employeeId) throw forbidden('Only managers can see their team.');
    return reportIds(ctx, ctx.actor.employeeId);
  }
  if (scope === 'me') return ctx.actor?.employeeId ? [ctx.actor.employeeId] : [];
  throw badRequest('compliance_invalid', 'Unknown scope.');
}

/** Active people in a scope, for filters and pickers. */
export async function listPeople(ctx, { scope } = {}) {
  await requireModule(ctx, MODULE);
  const ids = await scopeIds(ctx, scope);
  const { rows } = await ctx.db.query(
    `select e.id, e.full_name, e.employee_code, e.user_id, d.name as department
       from employees e left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
      where e.tenant_id = $1 and e.status = 'active' and ($2::uuid[] is null or e.id = any($2))
      order by e.full_name`, [ctx.tenant.id, ids]);
  return rows;
}

/* ------------------------------------------------------------- documents */

const DOC_SELECT = `
  select c.*, e.full_name as employee_name, e.employee_code, e.status as employee_status, d.name as department
    from compliance_documents c
    join employees e on e.id = c.employee_id and e.tenant_id = c.tenant_id
    left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id`;

const withDocStatus = (today) => (r) => ({
  ...r, label: r.doc_type === 'other' ? (r.title || DOC_TYPES.other) : DOC_TYPES[r.doc_type],
  status: expiryStatus(r.expires_on, today), days_left: r.expires_on ? diffDays(today, r.expires_on) : null,
});

/** query: { scope, employeeId, status: 'all' | 'attention' | 'expired' | 'expiring' | 'valid', type } */
export async function listDocuments(ctx, { scope, employeeId = null, status = 'all', type = null } = {}) {
  await requireModule(ctx, MODULE);
  const ids = await scopeIds(ctx, scope);
  const today = tenantToday(ctx);
  const params = [ctx.tenant.id, ids];
  let where = `c.tenant_id = $1 and ($2::uuid[] is null or c.employee_id = any($2))`;
  if (!isHr(ctx) && !isSystem(ctx)) {
    params.push(ctx.actor?.employeeId ?? null);
    where += ` and (c.review_status is null or c.employee_id = $${params.length})`;
  }
  // Former employees' papers no longer matter unless someone looks them up by name.
  if (!employeeId) where += ` and e.status = 'active'`;
  if (employeeId) { params.push(employeeId); where += ` and c.employee_id = $${params.length}`; }
  if (type) {
    if (!Object.hasOwn(DOC_TYPES, type)) throw badRequest('compliance_invalid', 'Unknown document type.');
    params.push(type); where += ` and c.doc_type = $${params.length}`;
  }
  if (status === 'review') where += " and c.review_status = 'submitted'";
  const { rows } = await ctx.db.query(
    `${DOC_SELECT} where ${where}
      order by (c.review_status in ('requested', 'submitted', 'changes_requested')) desc nulls last,
        (c.expires_on is null), c.expires_on, e.full_name limit 2000`, params).catch((err) => {
    if (err.code === '22P02') throw badRequest('compliance_invalid', 'Unknown employee.');
    throw err;
  });
  const files = await filesOf(ctx, rows.map((r) => r.id));
  const all = rows.map(withDocStatus(today)).map((d) => ({ ...d, files: files.get(d.id) ?? [] }));
  const counts = { expired: 0, expiring: 0, valid: 0, total: all.length };
  for (const d of all) counts[d.status] += 1;
  const shown = status === 'all' || status === 'review' ? all
    : status === 'attention' ? all.filter((d) => d.status !== 'valid' || ['requested', 'submitted', 'changes_requested'].includes(d.review_status))
    : all.filter((d) => d.status === status);
  return { today, documents: shown, counts, types: DOC_TYPES };
}

function validateDocument(input, before = null) {
  const pick = (k, col) => (input[k] !== undefined ? input[k] : before?.[col]);
  const v = {
    employee_id: pick('employeeId', 'employee_id'),
    doc_type: pick('docType', 'doc_type'),
    title: optional(pick('title', 'title')),
    doc_number: optional(pick('docNumber', 'doc_number')),
    issued_on: pick('issuedOn', 'issued_on') || null,
    expires_on: pick('expiresOn', 'expires_on') || null,
    notes: optional(pick('notes', 'notes')),
  };
  const errors = [];
  if (!v.employee_id) errors.push('Choose the employee.');
  if (typeof v.doc_type !== 'string' || !Object.hasOwn(DOC_TYPES, v.doc_type)) errors.push('Choose the type of document.');
  if (v.doc_type === 'other' && !v.title) errors.push('Give the document a name.');
  if (v.title && v.title.length > 120) errors.push('Keep the name under 120 characters.');
  if (v.doc_number && v.doc_number.length > 100) errors.push('Keep the document number under 100 characters.');
  if (v.issued_on && !isYmd(v.issued_on)) errors.push('The issue date is not a valid date.');
  if (v.expires_on && !isYmd(v.expires_on)) errors.push('The expiry date is not a valid date.');
  if (v.issued_on && v.expires_on && isYmd(v.issued_on) && isYmd(v.expires_on) && v.expires_on < v.issued_on) {
    errors.push("The expiry date can't be before the issue date.");
  }
  if (v.notes && v.notes.length > 1000) errors.push('Keep the notes under 1000 characters.');
  if (errors.length) throw badRequest('document_invalid', errors.join(' '), { details: { errors } });
  return v;
}

async function loadDocument(ctx, id) {
  const d = await ctx.db.one(`${DOC_SELECT} where c.tenant_id = $1 and c.id = $2`, [ctx.tenant.id, id]).catch(catchUuid);
  if (!d) throw notFound('Document');
  return d;
}

async function insertDocument(ctx, db, v, status = null) {
  const row = await db.one(
    `insert into compliance_documents (tenant_id, employee_id, doc_type, title, doc_number, issued_on, expires_on, notes, created_by, review_status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
    [ctx.tenant.id, v.employee_id, v.doc_type, v.title, v.doc_number, v.issued_on, v.expires_on, v.notes, ctx.actor?.userId ?? null, status]);
  await audit(db, ctx, { action: 'compliance.document_added', entityType: 'compliance_document', entityId: row.id, newValue: row });
  return row;
}

export async function createDocument(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const v = validateDocument(input);
  await assertInTenant(ctx, 'employees', v.employee_id, 'employee');
  return ctx.db.tx((db) => insertDocument(ctx, db, v));
}

export async function requestDocument(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const v = validateDocument(input);
  return ctx.db.tx(async (db) => {
    const employee = await db.one(
      `select e.user_id from employees e join users u on u.id = e.user_id and u.tenant_id = e.tenant_id
       where e.tenant_id = $1 and e.id = $2 and e.status = 'active' and u.is_active`,
      [ctx.tenant.id, v.employee_id]).catch(catchUuid);
    if (!employee) throw badRequest('document_invalid', 'Choose an active employee with an active login.');
    const row = await insertDocument(ctx, db, v, 'requested');
    await notify({ ...ctx, db }, { userIds: [employee.user_id], event: 'document_requested' });
    return row;
  });
}

export async function updateDocument(ctx, id, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadDocument(ctx, id);
  const v = validateDocument(input, before);
  if (before.review_status && (v.employee_id !== before.employee_id || v.doc_type !== before.doc_type)) {
    throw badRequest('document_invalid', 'The employee and document type are fixed for this submission.');
  }
  await assertInTenant(ctx, 'employees', v.employee_id, 'employee');
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `update compliance_documents set employee_id = $3, doc_type = $4, title = $5, doc_number = $6, issued_on = $7,
              expires_on = $8, notes = $9, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`,
      [ctx.tenant.id, id, v.employee_id, v.doc_type, v.title, v.doc_number, v.issued_on, v.expires_on, v.notes]);
    await audit(db, ctx, { action: 'compliance.document_updated', entityType: 'compliance_document', entityId: id, oldValue: before, newValue: row });
    return row;
  });
}

export async function deleteDocument(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadDocument(ctx, id);
  await ctx.db.tx(async (db) => {
    await db.query('delete from compliance_documents where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.document_deleted', entityType: 'compliance_document', entityId: id, oldValue: before });
  });
}

/* ------------------------------------------------- document scans / PDFs */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_DOCUMENT = 5;
const CHUNK_BYTES = 512 * 1024;
/** Allowed scans: extension -> [mime, does the content match?]. */
const FILE_TYPES = {
  pdf: ['application/pdf', (b) => b.subarray(0, 5).toString('latin1') === '%PDF-'],
  png: ['image/png', (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  jpg: ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  jpeg: ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  webp: ['image/webp', (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'],
};
export const FILE_EXTENSIONS = Object.keys(FILE_TYPES);

/** document id -> its files (without the data). */
async function filesOf(ctx, documentIds) {
  const map = new Map();
  if (!documentIds.length) return map;
  const { rows } = await ctx.db.query(
    `select id, document_id, file_name, mime, size_bytes, created_at from compliance_document_files
      where tenant_id = $1 and document_id = any($2::uuid[]) order by created_at`, [ctx.tenant.id, documentIds]);
  for (const f of rows) {
    if (!map.has(f.document_id)) map.set(f.document_id, []);
    map.get(f.document_id).push(f);
  }
  return map;
}

/** HR attaches a scan or PDF. input: { fileName, dataUrl: 'data:...;base64,...' (or plain base64) } */
export async function addDocumentFile(ctx, documentId, { fileName, dataUrl } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const file = parseDocumentFile({ fileName, dataUrl });
  return ctx.db.tx(async (db) => {
    const doc = await lockDocument(ctx, db, documentId);
    if (doc.review_status) throw conflict('document_in_review', 'Use the document submission workflow to replace this file.');
    const { n } = await db.one('select count(*)::int as n from compliance_document_files where tenant_id = $1 and document_id = $2', [ctx.tenant.id, documentId]);
    if (n >= MAX_FILES_PER_DOCUMENT) throw conflict('too_many_files', `A document can have at most ${MAX_FILES_PER_DOCUMENT} files. Remove one first.`);
    return storeDocumentFile(ctx, db, doc, file);
  });
}

async function lockDocument(ctx, db, id) {
  const doc = await db.one('select * from compliance_documents where tenant_id = $1 and id = $2 for update', [ctx.tenant.id, id]).catch(catchUuid);
  if (!doc) throw notFound('Document');
  return doc;
}

function parseDocumentFile({ fileName, dataUrl }) {
  const name = String(fileName ?? '').replace(/[\\/\r\n"]/g, '_').trim().slice(0, 200);
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const type = Object.hasOwn(FILE_TYPES, ext) ? FILE_TYPES[ext] : null;
  if (!name || !type) throw badRequest('file_invalid', `Upload a PDF or a picture (${FILE_EXTENSIONS.map((e) => e.toUpperCase()).join(', ')}).`);
  const buf = Buffer.from(typeof dataUrl === 'string' ? dataUrl.replace(/^data:[^,]*;base64,/, '') : '', 'base64');
  if (!buf.length) throw badRequest('file_invalid', 'The file is empty.');
  if (buf.length > MAX_FILE_BYTES) throw badRequest('file_too_big', 'Files must be 10 MB or smaller.');
  if (!type[1](buf)) throw badRequest('file_invalid', `This doesn't look like a real .${ext} file.`);
  return { name, mime: type[0], buf };
}

async function storeDocumentFile(ctx, db, doc, { name, mime, buf }) {
  const documentId = doc.id;
  const chunks = Math.ceil(buf.length / CHUNK_BYTES);
  const file = await db.one(
    `insert into compliance_document_files (tenant_id, document_id, file_name, mime, size_bytes, chunk_count, uploaded_by)
     values ($1, $2, $3, $4, $5, $6, $7) returning id, document_id, file_name, mime, size_bytes, created_at`,
    [ctx.tenant.id, documentId, name, mime, buf.length, chunks, ctx.actor?.userId ?? null]);
  for (let i = 0; i < chunks; i += 1) {
    await db.query('insert into compliance_document_file_chunks (tenant_id, file_id, seq, data) values ($1, $2, $3, $4)',
      [ctx.tenant.id, file.id, i, buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES).toString('base64')]);
  }
  await audit(db, ctx, { action: 'compliance.document_file_added', entityType: 'compliance_document', entityId: documentId,
    meta: { fileId: file.id, fileName: name, sizeBytes: buf.length, employeeId: doc.employee_id } });
  return file;
}

export async function submitDocument(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  const employeeId = ctx.actor?.employeeId;
  if (!employeeId) throw forbidden('An employee profile is required to upload a document.');
  const file = parseDocumentFile(input);
  return ctx.db.tx(async (db) => {
    const tx = { ...ctx, db };
    let doc;
    if (input.documentId == null) {
      const v = validateDocument({ ...input, employeeId }, null);
      doc = await insertDocument(ctx, db, v, 'submitted');
    } else {
      doc = await lockDocument(ctx, db, input.documentId);
      if (doc.employee_id !== employeeId) throw notFound('Document');
      if (!['requested', 'changes_requested'].includes(doc.review_status)) {
        throw conflict('document_unavailable', 'This document is not awaiting an upload.');
      }
      await db.query('delete from compliance_document_files where tenant_id = $1 and document_id = $2', [ctx.tenant.id, doc.id]);
      doc = await db.one(`update compliance_documents
        set review_status = 'submitted', review_note = null, reviewed_at = null, reviewed_by = null, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, doc.id]);
    }
    await storeDocumentFile(ctx, db, doc, file);
    await notify(tx, { userIds: await hrUserIds(tx), event: 'document_submitted' });
    return doc;
  });
}

export async function reviewDocument(ctx, id, { decision, note, fileId } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  if (!['verified', 'changes_requested'].includes(decision)) throw badRequest('document_invalid', 'Choose a review decision.');
  const comment = optional(note);
  if (comment?.length > 1000 || (decision === 'changes_requested' && !comment)) {
    throw badRequest('document_invalid', 'Enter a reason for requesting changes, up to 1000 characters.');
  }
  return ctx.db.tx(async (db) => {
    const doc = await lockDocument(ctx, db, id);
    const current = await db.one('select id from compliance_document_files where tenant_id = $1 and document_id = $2', [ctx.tenant.id, id]);
    if (doc.review_status !== 'submitted' || !current || current.id !== fileId) {
      throw conflict('document_unavailable', 'Refresh the page to review the current submission.');
    }
    const row = await db.one(`update compliance_documents
      set review_status = $3, review_note = $4, reviewed_at = now(), reviewed_by = $5, updated_at = now()
      where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, id, decision, comment, ctx.actor?.userId ?? null]);
    await audit(db, ctx, { action: 'compliance.document_reviewed', entityType: 'compliance_document', entityId: id,
      meta: { decision, fileId } });
    const tx = { ...ctx, db };
    await notify(tx, { userIds: [await userOfEmployee(tx, doc.employee_id)], event: 'document_reviewed' });
    return row;
  });
}

async function loadDocumentFile(ctx, fileId) {
  const f = await ctx.db.one(
    `select f.*, c.employee_id, c.review_status from compliance_document_files f
       join compliance_documents c on c.id = f.document_id and c.tenant_id = f.tenant_id
      where f.tenant_id = $1 and f.id = $2`, [ctx.tenant.id, fileId]).catch(catchUuid);
  if (!f) throw notFound('File');
  return f;
}

/** HR, the employee and a manager above them can download it. Returns { name, mime, buffer }. */
export async function getDocumentFile(ctx, fileId) {
  await requireModule(ctx, MODULE);
  const f = await loadDocumentFile(ctx, fileId);
  if (f.review_status && !isHr(ctx) && !isSystem(ctx) && ctx.actor?.employeeId !== f.employee_id) throw notFound('File');
  const ids = await scopeIds(ctx, defaultScope(ctx));
  if (ids && !ids.includes(f.employee_id) && ctx.actor?.employeeId !== f.employee_id) throw notFound('File');
  const { rows } = await ctx.db.query(
    'select data from compliance_document_file_chunks where tenant_id = $1 and file_id = $2 order by seq', [ctx.tenant.id, f.id]);
  if (rows.length !== f.chunk_count) throw notFound('File');
  return { name: f.file_name, mime: f.mime, buffer: Buffer.concat(rows.map((r) => Buffer.from(r.data, 'base64'))) };
}

export async function deleteDocumentFile(ctx, fileId) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const f = await loadDocumentFile(ctx, fileId);
  if (f.review_status) throw conflict('document_in_review', 'Files are managed through the document submission workflow.');
  await ctx.db.tx(async (db) => {
    await db.query('delete from compliance_document_files where tenant_id = $1 and id = $2', [ctx.tenant.id, fileId]);
    await audit(db, ctx, { action: 'compliance.document_file_deleted', entityType: 'compliance_document', entityId: f.document_id,
      meta: { fileId, fileName: f.file_name } });
  });
}

/* -------------------------------------------------------------- policies */

/** Active employees (with a scope) and which version of each policy they accepted. */
async function policyAcceptance(ctx, ids) {
  const { rows } = await ctx.db.query(
    `select p.id as policy_id, count(e.id)::int as total,
            count(a.id)::int as accepted
       from compliance_policies p
       cross join employees e
       left join policy_acknowledgements a on a.policy_id = p.id and a.employee_id = e.id and a.version = p.version
      where p.tenant_id = $1 and e.tenant_id = $1 and e.status = 'active' and ($2::uuid[] is null or e.id = any($2))
      group by p.id`, [ctx.tenant.id, ids]);
  return new Map(rows.map((r) => [r.policy_id, r]));
}

/**
 * Policies with my acceptance (for anyone who is an employee) and, beyond 'me', how many of the
 * people in scope accepted the current version. Non-HR only see active policies.
 * query: { scope, status: 'active' | 'archived' | 'all' }
 */
export async function listPolicies(ctx, { scope, status = 'active' } = {}) {
  await requireModule(ctx, MODULE);
  const sc = scope ?? defaultScope(ctx);
  const ids = await scopeIds(ctx, sc);
  if (!isHr(ctx) && status !== 'active') status = 'active';
  if (!['active', 'archived', 'all'].includes(status)) throw badRequest('compliance_invalid', 'Unknown status.');
  const { rows } = await ctx.db.query(
    `select p.id, p.title, p.version, p.status, p.published_at, p.updated_at, length(p.body) as length,
            a.acknowledged_at, a.version as accepted_version
       from compliance_policies p
       left join lateral (select acknowledged_at, version from policy_acknowledgements x
                           where x.policy_id = p.id and x.employee_id = $2 order by version desc limit 1) a on true
      where p.tenant_id = $1 and ($3 = 'all' or p.status = $3)
      order by p.status, p.published_at desc`, [ctx.tenant.id, ctx.actor?.employeeId ?? null, status]);
  const stats = sc === 'me' ? new Map() : await policyAcceptance(ctx, ids);
  return rows.map((p) => ({
    ...p,
    accepted: p.accepted_version === p.version, // I accepted the current version
    acceptedOlder: p.accepted_version != null && p.accepted_version !== p.version,
    stats: stats.get(p.id) ?? null,
  }));
}

async function loadPolicy(ctx, id) {
  const p = await ctx.db.one('select * from compliance_policies where tenant_id = $1 and id = $2', [ctx.tenant.id, id]).catch(catchUuid);
  if (!p || (p.status !== 'active' && !isHr(ctx) && !isSystem(ctx))) throw notFound('Policy');
  return p;
}

/** One policy with its text; HR and managers also get who in their scope accepted it. */
export async function getPolicy(ctx, id, { scope } = {}) {
  await requireModule(ctx, MODULE);
  const p = await loadPolicy(ctx, id);
  const mine = ctx.actor?.employeeId ? await ctx.db.one(
    `select version, acknowledged_at from policy_acknowledgements where policy_id = $1 and employee_id = $2 order by version desc limit 1`,
    [id, ctx.actor.employeeId]) : null;
  const sc = scope ?? defaultScope(ctx);
  let people = null;
  if (sc !== 'me') {
    const ids = await scopeIds(ctx, sc);
    people = (await ctx.db.query(
      `select e.id, e.full_name, e.employee_code, d.name as department, a.version as accepted_version, a.acknowledged_at
         from employees e
         left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
         left join lateral (select version, acknowledged_at from policy_acknowledgements x
                             where x.policy_id = $2 and x.employee_id = e.id order by version desc limit 1) a on true
        where e.tenant_id = $1 and e.status = 'active' and ($3::uuid[] is null or e.id = any($3))
        order by (a.version = $4) nulls first, e.full_name`, [ctx.tenant.id, id, ids, p.version])).rows
      .map((r) => ({ ...r, accepted: r.accepted_version === p.version }));
  }
  return {
    ...p, accepted: mine?.version === p.version, acknowledged_at: mine?.acknowledged_at ?? null,
    accepted_version: mine?.version ?? null, canAccept: !!ctx.actor?.employeeId && p.status === 'active', people,
  };
}

function validatePolicy(input, before = null) {
  const v = {
    title: input.title !== undefined ? clean(input.title) : before?.title,
    body: input.body !== undefined ? clean(input.body) : before?.body,
  };
  const errors = [];
  if (!v.title) errors.push('Give the policy a title.');
  else if (v.title.length > 200) errors.push('Keep the title under 200 characters.');
  if (!v.body) errors.push('Write the policy text.');
  else if (v.body.length > 50000) errors.push('Keep the policy text under 50,000 characters.');
  if (errors.length) throw badRequest('policy_invalid', errors.join(' '), { details: { errors } });
  return v;
}

/** Every active employee with a login, except the person publishing. */
async function everyoneToNotify(ctx, db) {
  const { rows } = await db.query(
    `select user_id from employees where tenant_id = $1 and status = 'active' and user_id is not null`, [ctx.tenant.id]);
  return rows.map((r) => r.user_id).filter((u) => u !== ctx.actor?.userId);
}

/** Publishes a policy: everyone is asked to read and accept it. */
export async function createPolicy(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const v = validatePolicy(input);
  const by = await actorName(ctx);
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `insert into compliance_policies (tenant_id, title, body, created_by, updated_by) values ($1, $2, $3, $4, $4) returning *`,
      [ctx.tenant.id, v.title, v.body, ctx.actor?.userId ?? null]);
    await audit(db, ctx, { action: 'compliance.policy_published', entityType: 'compliance_policy', entityId: row.id,
      newValue: { title: row.title, version: row.version } });
    await notify({ ...ctx, db }, { userIds: await everyoneToNotify(ctx, db), event: 'policy_published', channels: ['in_app', 'email'],
      params: { policyId: row.id, title: row.title, by } });
    return row;
  });
}

/**
 * Edits a policy. With askAgain (and a changed text or title) it becomes a new version that
 * everyone has to accept again; without it the change is a correction and earlier acceptances stand.
 */
export async function updatePolicy(ctx, id, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadPolicy(ctx, id);
  const v = validatePolicy(input, before);
  const changed = v.title !== before.title || v.body !== before.body;
  const bump = changed && input.askAgain === true;
  if (bump && before.status !== 'active') throw conflict('policy_archived', 'Restore the policy before asking everyone to accept it again.');
  const by = await actorName(ctx);
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `update compliance_policies set title = $3, body = $4, updated_by = $5, updated_at = now(),
              version = version + $6, published_at = case when $6 = 1 then now() else published_at end
        where tenant_id = $1 and id = $2 returning *`,
      [ctx.tenant.id, id, v.title, v.body, ctx.actor?.userId ?? null, bump ? 1 : 0]);
    await audit(db, ctx, { action: bump ? 'compliance.policy_new_version' : 'compliance.policy_edited', entityType: 'compliance_policy',
      entityId: id, oldValue: { title: before.title, version: before.version, body: before.body }, newValue: { title: row.title, version: row.version, body: row.body } });
    if (bump) {
      await notify({ ...ctx, db }, { userIds: await everyoneToNotify(ctx, db), event: 'policy_updated', channels: ['in_app', 'email'],
        params: { policyId: id, title: row.title, by, version: row.version } });
    }
    return row;
  });
}

/** Archive (no longer asked or shown to employees) or restore a policy. */
export async function setPolicyStatus(ctx, id, { status } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  if (!['active', 'archived'].includes(status)) throw badRequest('policy_invalid', 'Status must be active or archived.');
  const before = await loadPolicy(ctx, id);
  if (before.status === status) return before;
  return ctx.db.tx(async (db) => {
    const row = await db.one(`update compliance_policies set status = $3, updated_by = $4, updated_at = now() where tenant_id = $1 and id = $2 returning *`,
      [ctx.tenant.id, id, status, ctx.actor?.userId ?? null]);
    await audit(db, ctx, { action: `compliance.policy_${status === 'archived' ? 'archived' : 'restored'}`, entityType: 'compliance_policy', entityId: id,
      oldValue: { status: before.status }, newValue: { status } });
    return row;
  });
}

/** Deletes a policy published by mistake. Once someone accepted it, it is kept as a record: archive it instead. */
export async function deletePolicy(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadPolicy(ctx, id);
  const { n } = await ctx.db.one('select count(*)::int as n from policy_acknowledgements where policy_id = $1', [id]);
  if (n) throw conflict('policy_accepted', `${n} ${n === 1 ? 'person has' : 'people have'} accepted this policy, so it is kept as a record. Archive it instead.`);
  await ctx.db.tx(async (db) => {
    await db.query('delete from compliance_policies where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.policy_deleted', entityType: 'compliance_policy', entityId: id,
      oldValue: { title: before.title, version: before.version } });
  });
}

/** "I have read and accept this policy" (the current version), by the signed-in employee. */
export async function acknowledgePolicy(ctx, id) {
  await requireModule(ctx, MODULE);
  if (!ctx.actor?.employeeId) throw forbidden('Only employees can accept policies.');
  const p = await loadPolicy(ctx, id);
  if (p.status !== 'active') throw conflict('policy_archived', 'This policy is no longer in use.');
  await ctx.db.tx(async (db) => {
    const row = await db.one(
      `insert into policy_acknowledgements (tenant_id, policy_id, version, employee_id) values ($1, $2, $3, $4)
       on conflict (policy_id, employee_id, version) do nothing returning id`, [ctx.tenant.id, id, p.version, ctx.actor.employeeId]);
    if (row) {
      await audit(db, ctx, { action: 'compliance.policy_accepted', entityType: 'compliance_policy', entityId: id,
        meta: { version: p.version, employeeId: ctx.actor.employeeId } });
    }
  });
  return getPolicy(ctx, id, { scope: 'me' });
}

/* ----------------------------------------------------------- obligations */

const withObligationStatus = (today) => (o) => ({
  ...o, category_label: CATEGORIES[o.category],
  overdue: o.status === 'pending' && o.due_date < today,
  due_soon: o.status === 'pending' && o.due_date >= today && o.due_date <= addDays(today, DUE_SOON_DAYS),
  days_left: diffDays(today, o.due_date),
});

/** query: { status: 'open' | 'done' | 'all' } (HR only). */
export async function listObligations(ctx, { status = 'open' } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  if (!['open', 'done', 'all'].includes(status)) throw badRequest('compliance_invalid', 'Unknown status.');
  const today = tenantToday(ctx);
  const { rows } = await ctx.db.query(
    `select o.*, coalesce(e.full_name, case when o.completed_by is null then null else 'HR' end) as completed_by_name
       from compliance_obligations o
       left join employees e on e.user_id = o.completed_by and e.tenant_id = o.tenant_id
      where o.tenant_id = $1 and ($2 = 'all' or o.status = case $2 when 'open' then 'pending' else 'done' end)
      order by case when o.status = 'pending' then o.due_date end, o.completed_on desc nulls last, o.title
      limit 1000`, [ctx.tenant.id, status]);
  const c = await ctx.db.one(
    `select count(*) filter (where status = 'pending' and due_date < $2)::int as overdue,
            count(*) filter (where status = 'pending' and due_date between $2 and $3)::int as due_soon,
            count(*) filter (where status = 'pending')::int as open,
            count(*) filter (where status = 'done')::int as done
       from compliance_obligations where tenant_id = $1`, [ctx.tenant.id, today, addDays(today, DUE_SOON_DAYS)]);
  return { today, obligations: rows.map(withObligationStatus(today)), counts: c, categories: CATEGORIES, frequencies: Object.keys(FREQUENCIES) };
}

function validateObligation(input, before = null) {
  const pick = (k, col) => (input[k] !== undefined ? input[k] : before?.[col]);
  const v = {
    title: clean(pick('title', 'title')),
    category: pick('category', 'category') ?? 'other',
    frequency: pick('frequency', 'frequency') ?? 'once',
    due_date: pick('dueDate', 'due_date'),
    notes: optional(pick('notes', 'notes')),
  };
  const errors = [];
  if (!v.title) errors.push('Give the obligation a title.');
  else if (v.title.length > 200) errors.push('Keep the title under 200 characters.');
  if (!CATEGORIES[v.category]) errors.push('Choose a category.');
  if (!(v.frequency in FREQUENCIES)) errors.push('Choose how often it repeats.');
  if (!isYmd(v.due_date)) errors.push('Choose the due date.');
  if (v.notes && v.notes.length > 2000) errors.push('Keep the notes under 2000 characters.');
  if (errors.length) throw badRequest('obligation_invalid', errors.join(' '), { details: { errors } });
  return v;
}

async function loadObligation(ctx, id) {
  const o = await ctx.db.one('select * from compliance_obligations where tenant_id = $1 and id = $2', [ctx.tenant.id, id]).catch(catchUuid);
  if (!o) throw notFound('Obligation');
  return o;
}

export async function createObligation(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const v = validateObligation(input);
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `insert into compliance_obligations (tenant_id, series_id, title, category, frequency, due_date, notes, created_by)
       values ($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7) returning *`,
      [ctx.tenant.id, v.title, v.category, v.frequency, v.due_date, v.notes, ctx.actor?.userId ?? null]);
    await audit(db, ctx, { action: 'compliance.obligation_added', entityType: 'compliance_obligation', entityId: row.id, newValue: row });
    return row;
  });
}

export async function updateObligation(ctx, id, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadObligation(ctx, id);
  const v = validateObligation(input, before);
  return ctx.db.tx(async (db) => {
    const clash = v.due_date !== before.due_date && await db.one(
      'select 1 from compliance_obligations where tenant_id = $1 and series_id = $2 and due_date = $3 and id <> $4',
      [ctx.tenant.id, before.series_id, v.due_date, id]);
    if (clash) throw conflict('obligation_exists', 'This obligation already has an entry for that due date.');
    const row = await db.one(
      `update compliance_obligations set title = $3, category = $4, frequency = $5, due_date = $6, notes = $7, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, id, v.title, v.category, v.frequency, v.due_date, v.notes]);
    await audit(db, ctx, { action: 'compliance.obligation_updated', entityType: 'compliance_obligation', entityId: id, oldValue: before, newValue: row });
    return row;
  });
}

/**
 * Marks an obligation done (with the date and a challan / receipt number). A repeating one gets its
 * next entry (next month / quarter / year after this due date) so it never drops off the list.
 */
export async function completeObligation(ctx, id, { completedOn, reference, notes } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadObligation(ctx, id);
  if (before.status === 'done') throw conflict('obligation_done', 'This obligation is already marked as done.');
  const today = tenantToday(ctx);
  const on = completedOn || today;
  const errors = [];
  if (!isYmd(on)) errors.push('The completion date is not a valid date.');
  else if (on > today) errors.push("The completion date can't be in the future.");
  const ref = optional(reference);
  if (ref && ref.length > 200) errors.push('Keep the reference under 200 characters.');
  const note = notes !== undefined ? optional(notes) : before.notes;
  if (note && note.length > 2000) errors.push('Keep the notes under 2000 characters.');
  if (errors.length) throw badRequest('obligation_invalid', errors.join(' '), { details: { errors } });
  return ctx.db.tx(async (db) => {
    const done = await db.one(
      `update compliance_obligations set status = 'done', completed_on = $3, completed_by = $4, reference = $5, notes = $6, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, id, on, ctx.actor?.userId ?? null, ref, note]);
    let next = null;
    const step = FREQUENCIES[before.frequency];
    if (step) {
      next = await db.one(
        `insert into compliance_obligations (tenant_id, series_id, title, category, frequency, due_date, created_by)
         values ($1, $2, $3, $4, $5, $6, $7) on conflict (tenant_id, series_id, due_date) do nothing returning *`,
        [ctx.tenant.id, before.series_id, before.title, before.category, before.frequency, addMonths(before.due_date, step), ctx.actor?.userId ?? null]);
    }
    await audit(db, ctx, { action: 'compliance.obligation_done', entityType: 'compliance_obligation', entityId: id,
      newValue: { completedOn: on, reference: ref }, meta: { nextId: next?.id ?? null, nextDue: next?.due_date ?? null } });
    return { done, next };
  });
}

/** Undo "done" (marked by mistake). The next repeat stays if it was already created. */
export async function reopenObligation(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadObligation(ctx, id);
  if (before.status !== 'done') return before;
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `update compliance_obligations set status = 'pending', completed_on = null, completed_by = null, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.obligation_reopened', entityType: 'compliance_obligation', entityId: id,
      oldValue: { completedOn: before.completed_on, reference: before.reference } });
    return row;
  });
}

export async function deleteObligation(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadObligation(ctx, id);
  await ctx.db.tx(async (db) => {
    await db.query('delete from compliance_obligations where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.obligation_deleted', entityType: 'compliance_obligation', entityId: id, oldValue: before });
  });
}

/* ------------------------------------------------------------- trainings */

/** Latest completion of each training by each person in scope. */
async function latestRecords(ctx, ids) {
  const { rows } = await ctx.db.query(
    `select distinct on (r.employee_id, r.training_id) r.id, r.employee_id, r.training_id, r.completed_on, r.expires_on, r.notes
       from training_records r join employees e on e.id = r.employee_id and e.tenant_id = r.tenant_id
      where r.tenant_id = $1 and e.status = 'active' and ($2::uuid[] is null or r.employee_id = any($2))
      order by r.employee_id, r.training_id, r.completed_on desc, r.created_at desc`, [ctx.tenant.id, ids]);
  return rows;
}

/** A person's status for a training: 'valid' | 'expiring' | 'expired' | 'missing' (mandatory, never done) | 'not_required'. */
const trainingStatus = (training, record, today) => (record ? expiryStatus(record.expires_on, today) : training.mandatory ? 'missing' : 'not_required');

/**
 * The training matrix: each person in scope against each active training, with their latest completion.
 * Also the totals per training. query: { scope, includeInactive }
 */
export async function trainingMatrix(ctx, { scope, includeInactive = false } = {}) {
  await requireModule(ctx, MODULE);
  const ids = await scopeIds(ctx, scope);
  const today = tenantToday(ctx);
  const all = includeInactive === true || includeInactive === 'true';
  const { rows: trainings } = await ctx.db.query(
    `select * from compliance_trainings where tenant_id = $1 and (active or ($2 and $3)) order by active desc, mandatory desc, title`,
    [ctx.tenant.id, all, isHr(ctx)]);
  const people = await listPeopleIn(ctx, ids);
  const records = await latestRecords(ctx, ids);
  const byKey = new Map(records.map((r) => [`${r.employee_id}:${r.training_id}`, r]));
  const totals = Object.fromEntries(trainings.map((t) => [t.id, { valid: 0, expiring: 0, expired: 0, missing: 0, not_required: 0 }]));
  const rows = people.map((p) => {
    const cells = {};
    for (const t of trainings) {
      const r = byKey.get(`${p.id}:${t.id}`) ?? null;
      const status = t.active ? trainingStatus(t, r, today) : (r ? expiryStatus(r.expires_on, today) : 'not_required');
      totals[t.id][status] += 1;
      cells[t.id] = { status, record_id: r?.id ?? null, completed_on: r?.completed_on ?? null, expires_on: r?.expires_on ?? null };
    }
    return { ...p, cells };
  });
  return { today, trainings: trainings.map((t) => ({ ...t, totals: totals[t.id] })), people: rows };
}

async function listPeopleIn(ctx, ids) {
  const { rows } = await ctx.db.query(
    `select e.id, e.full_name, e.employee_code, d.name as department
       from employees e left join departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
      where e.tenant_id = $1 and e.status = 'active' and ($2::uuid[] is null or e.id = any($2))
      order by e.full_name`, [ctx.tenant.id, ids]);
  return rows;
}

function validateTraining(input, before = null) {
  const pick = (k, col) => (input[k] !== undefined ? input[k] : before?.[col]);
  const months = pick('validityMonths', 'validity_months');
  const v = {
    title: clean(pick('title', 'title')),
    description: optional(pick('description', 'description')),
    validity_months: months === '' || months == null ? null : Number(months),
    mandatory: pick('mandatory', 'mandatory') ?? true,
    active: pick('active', 'active') ?? true,
  };
  const errors = [];
  if (!v.title) errors.push('Give the training a name.');
  else if (v.title.length > 200) errors.push('Keep the name under 200 characters.');
  if (v.description && v.description.length > 2000) errors.push('Keep the description under 2000 characters.');
  if (v.validity_months != null && (!Number.isInteger(v.validity_months) || v.validity_months < 1 || v.validity_months > 120)) {
    errors.push('Validity must be a whole number of months from 1 to 120, or empty if it never expires.');
  }
  if (typeof v.mandatory !== 'boolean' || typeof v.active !== 'boolean') errors.push('Mandatory and active must be yes or no.');
  if (errors.length) throw badRequest('training_invalid', errors.join(' '), { details: { errors } });
  return v;
}

async function loadTraining(ctx, id) {
  const t = await ctx.db.one('select * from compliance_trainings where tenant_id = $1 and id = $2', [ctx.tenant.id, id]).catch(catchUuid);
  if (!t) throw notFound('Training');
  return t;
}

export async function createTraining(ctx, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const v = validateTraining(input);
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `insert into compliance_trainings (tenant_id, title, description, validity_months, mandatory, active)
       values ($1, $2, $3, $4, $5, $6) returning *`, [ctx.tenant.id, v.title, v.description, v.validity_months, v.mandatory, v.active]);
    await audit(db, ctx, { action: 'compliance.training_added', entityType: 'compliance_training', entityId: row.id, newValue: row });
    return row;
  });
}

/** Changing the validity applies to completions recorded from now on; earlier ones keep their expiry date. */
export async function updateTraining(ctx, id, input = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadTraining(ctx, id);
  const v = validateTraining(input, before);
  return ctx.db.tx(async (db) => {
    const row = await db.one(
      `update compliance_trainings set title = $3, description = $4, validity_months = $5, mandatory = $6, active = $7, updated_at = now()
        where tenant_id = $1 and id = $2 returning *`, [ctx.tenant.id, id, v.title, v.description, v.validity_months, v.mandatory, v.active]);
    await audit(db, ctx, { action: 'compliance.training_updated', entityType: 'compliance_training', entityId: id, oldValue: before, newValue: row });
    return row;
  });
}

/** Deletes a training added by mistake. Once completions are recorded it is kept: switch it off instead. */
export async function deleteTraining(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await loadTraining(ctx, id);
  const { n } = await ctx.db.one('select count(*)::int as n from training_records where training_id = $1', [id]);
  if (n) throw conflict('training_has_records', `${n} ${n === 1 ? 'completion is' : 'completions are'} recorded for this training, so it is kept. Switch it off (not active) instead.`);
  await ctx.db.tx(async (db) => {
    await db.query('delete from compliance_trainings where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.training_deleted', entityType: 'compliance_training', entityId: id, oldValue: before });
  });
}

/** Records that these people completed the training on a date; it is valid for the training's validity. */
export async function recordTraining(ctx, trainingId, { employeeIds, completedOn, notes } = {}) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const t = await loadTraining(ctx, trainingId);
  const ids = [...new Set(Array.isArray(employeeIds) ? employeeIds : [])];
  const today = tenantToday(ctx);
  const on = completedOn || today;
  const note = optional(notes);
  const errors = [];
  if (!ids.length) errors.push('Choose who completed the training.');
  if (ids.length > 500) errors.push('Choose at most 500 people at once.');
  if (!isYmd(on)) errors.push('The completion date is not a valid date.');
  else if (on > today) errors.push("The completion date can't be in the future.");
  if (note && note.length > 1000) errors.push('Keep the notes under 1000 characters.');
  if (errors.length) throw badRequest('training_invalid', errors.join(' '), { details: { errors } });
  const { rows: valid } = await ctx.db.query('select id from employees where tenant_id = $1 and id = any($2::uuid[])', [ctx.tenant.id, ids])
    .catch((err) => { if (err.code === '22P02') return { rows: [] }; throw err; });
  if (valid.length !== ids.length) throw badRequest('reference_invalid', 'Some of the chosen people are not employees of this company.');
  const expires = t.validity_months ? addDays(addMonths(on, t.validity_months), -1) : null;
  return ctx.db.tx(async (db) => {
    for (const employeeId of ids) {
      await db.query(
        `insert into training_records (tenant_id, training_id, employee_id, completed_on, expires_on, notes, recorded_by)
         values ($1, $2, $3, $4, $5, $6, $7)`, [ctx.tenant.id, trainingId, employeeId, on, expires, note, ctx.actor?.userId ?? null]);
    }
    await audit(db, ctx, { action: 'compliance.training_recorded', entityType: 'compliance_training', entityId: trainingId,
      meta: { people: ids.length, completedOn: on, expiresOn: expires } });
    return { recorded: ids.length, completedOn: on, expiresOn: expires };
  });
}

/** A person's completions of one training, newest first. */
export async function trainingHistory(ctx, trainingId, employeeId) {
  await requireModule(ctx, MODULE);
  const ids = await scopeIds(ctx, defaultScope(ctx));
  if (ids && !ids.includes(employeeId) && ctx.actor?.employeeId !== employeeId) throw notFound('Employee');
  await loadTraining(ctx, trainingId);
  const { rows } = await ctx.db.query(
    `select id, completed_on, expires_on, notes, created_at from training_records
      where tenant_id = $1 and training_id = $2 and employee_id = $3 order by completed_on desc, created_at desc`,
    [ctx.tenant.id, trainingId, employeeId]).catch((err) => { if (err.code === '22P02') throw notFound('Employee'); throw err; });
  return rows;
}

export async function deleteTrainingRecord(ctx, id) {
  await requireModule(ctx, MODULE);
  requireHr(ctx);
  const before = await ctx.db.one('select * from training_records where tenant_id = $1 and id = $2', [ctx.tenant.id, id]).catch(catchUuid);
  if (!before) throw notFound('Training record');
  await ctx.db.tx(async (db) => {
    await db.query('delete from training_records where tenant_id = $1 and id = $2', [ctx.tenant.id, id]);
    await audit(db, ctx, { action: 'compliance.training_record_deleted', entityType: 'training_record', entityId: id, oldValue: before });
  });
}

/* --------------------------------------------------------------- summary */

/**
 * Counts for the dashboards, for a scope, plus "mine" for anyone who is an employee:
 * policies I still have to accept, my documents and trainings that need attention.
 */
export async function summary(ctx, { scope } = {}) {
  await requireModule(ctx, MODULE);
  const sc = scope ?? defaultScope(ctx);
  const ids = await scopeIds(ctx, sc);
  const today = tenantToday(ctx);
  const warn = addDays(today, WARN_DAYS);

  const docs = await ctx.db.one(
    `select count(*) filter (where c.expires_on < $3)::int as expired,
            count(*) filter (where c.expires_on between $3 and $4)::int as expiring,
            count(*) filter (where c.review_status = 'submitted')::int as pending_review
       from compliance_documents c join employees e on e.id = c.employee_id and e.tenant_id = c.tenant_id
      where c.tenant_id = $1 and e.status = 'active' and ($2::uuid[] is null or c.employee_id = any($2))
        and ($5::boolean or c.review_status is null or c.employee_id = $6)`,
    [ctx.tenant.id, ids, today, warn, isHr(ctx) || isSystem(ctx), ctx.actor?.employeeId ?? null]);

  const pol = await ctx.db.one(
    `select count(distinct p.id)::int as active,
            count(*) filter (where e.id is not null and a.id is null)::int as pending,
            count(distinct e.id) filter (where e.id is not null and a.id is null)::int as people_pending
       from compliance_policies p
       left join employees e on e.tenant_id = p.tenant_id and e.status = 'active' and ($2::uuid[] is null or e.id = any($2))
       left join policy_acknowledgements a on a.policy_id = p.id and a.employee_id = e.id and a.version = p.version
      where p.tenant_id = $1 and p.status = 'active'`, [ctx.tenant.id, ids]);

  const matrix = await trainingMatrix(ctx, { scope: sc });
  const tr = { expired: 0, expiring: 0, missing: 0 };
  for (const t of matrix.trainings) for (const k of Object.keys(tr)) tr[k] += t.totals[k];

  let obligations = null;
  if (sc === 'company') {
    obligations = await ctx.db.one(
      `select count(*) filter (where due_date < $2)::int as overdue,
              count(*) filter (where due_date between $2 and $3)::int as due_soon
         from compliance_obligations where tenant_id = $1 and status = 'pending'`, [ctx.tenant.id, today, addDays(today, DUE_SOON_DAYS)]);
  }

  let mine = null;
  if (ctx.actor?.employeeId) {
    const me = ctx.actor.employeeId;
    const policies = (await listPolicies(ctx, { scope: 'me' })).filter((p) => !p.accepted)
      .map((p) => ({ id: p.id, title: p.title, version: p.version, acceptedOlder: p.acceptedOlder, published_at: p.published_at }));
    const { rows: myDocs } = await ctx.db.query(
      `${DOC_SELECT} where c.tenant_id = $1 and c.employee_id = $2
        and (c.expires_on <= $3 or c.review_status in ('requested', 'changes_requested')) order by c.expires_on`, [ctx.tenant.id, me, warn]);
    const myFiles = await filesOf(ctx, myDocs.map((d) => d.id));
    myDocs.forEach((d) => { d.files = myFiles.get(d.id) ?? []; });
    const myMatrix = sc === 'me' ? matrix : await trainingMatrix(ctx, { scope: 'me' });
    const trainings = myMatrix.trainings.map((t) => ({ id: t.id, title: t.title, ...myMatrix.people[0]?.cells[t.id] }))
      .filter((t) => ['missing', 'expired', 'expiring'].includes(t.status));
    mine = { policies, documents: myDocs.map(withDocStatus(today)), trainings };
  }

  const attention = docs.expired + docs.expiring + docs.pending_review + pol.pending + tr.expired + tr.expiring + tr.missing
    + (obligations ? obligations.overdue + obligations.due_soon : 0);
  return { scope: sc, today, warnDays: WARN_DAYS, documents: docs, policies: pol, trainings: tr, obligations, attention, mine };
}

/* ------------------------------------------------------------- reminders */

/**
 * Background job, once per company per day (after REMINDER_TIME local time). See the top of the file.
 * Returns how many people were notified.
 */
export async function sendComplianceReminders(ctx) {
  if (!(await isEnabled(ctx, MODULE))) return 0;
  if (localTime(ctx.clock.now(), ctx.tenant.timezone) < REMINDER_TIME) return 0;
  const today = tenantToday(ctx);
  return ctx.db.tx(async (db) => {
    const claimed = await db.one(
      `insert into compliance_reminders (tenant_id, day) values ($1, $2) on conflict do nothing returning day`, [ctx.tenant.id, today]);
    if (!claimed) return 0;
    const c = { ...ctx, db };
    const days = PERSON_MILESTONES.map((n) => addDays(today, n));
    const notified = new Set();
    const hrLines = [];

    const { rows: docs } = await db.query(
      `select c.doc_type, c.title, c.expires_on, e.full_name, e.user_id from compliance_documents c
         join employees e on e.id = c.employee_id and e.tenant_id = c.tenant_id
        where c.tenant_id = $1 and e.status = 'active' and c.expires_on = any($2::date[]) order by c.expires_on, e.full_name`,
      [ctx.tenant.id, days]);
    for (const d of docs) {
      const document = d.doc_type === 'other' ? (d.title || 'document') : DOC_TYPES[d.doc_type];
      const when = whenText(diffDays(today, d.expires_on));
      if (d.user_id) {
        await notify(c, { userIds: [d.user_id], event: 'document_expiring', channels: ['in_app', 'email'],
          params: { document, when, date: d.expires_on } });
        notified.add(d.user_id);
      }
      hrLines.push(`• ${d.full_name}: ${document} ${when} (${d.expires_on})`);
    }

    const { rows: records } = await db.query(
      `select * from (
         select distinct on (r.employee_id, r.training_id) r.expires_on, t.title, t.active, e.full_name, e.user_id
           from training_records r
           join compliance_trainings t on t.id = r.training_id and t.tenant_id = r.tenant_id
           join employees e on e.id = r.employee_id and e.tenant_id = r.tenant_id
          where r.tenant_id = $1 and e.status = 'active'
          order by r.employee_id, r.training_id, r.completed_on desc, r.created_at desc) x
        where x.active and x.expires_on = any($2::date[]) order by x.expires_on, x.full_name`, [ctx.tenant.id, days]);
    for (const r of records) {
      const when = whenText(diffDays(today, r.expires_on));
      if (r.user_id) {
        await notify(c, { userIds: [r.user_id], event: 'training_expiring', channels: ['in_app', 'email'],
          params: { training: r.title, when, date: r.expires_on } });
        notified.add(r.user_id);
      }
      hrLines.push(`• ${r.full_name}: "${r.title}" training ${when} (${r.expires_on})`);
    }

    const { rows: obligations } = await db.query(
      `select title, due_date from compliance_obligations
        where tenant_id = $1 and status = 'pending' and due_date = any($2::date[]) order by due_date, title`,
      [ctx.tenant.id, OBLIGATION_MILESTONES.map((n) => addDays(today, n))]);
    for (const o of obligations) {
      const n = diffDays(today, o.due_date);
      const when = n < 0 ? 'was due yesterday and is not done' : n === 0 ? 'is due today' : n === 1 ? 'is due tomorrow' : `is due in ${n} days`;
      hrLines.push(`• ${o.title} ${when} (${o.due_date})`);
    }

    if (hrLines.length) {
      const hr = await hrUserIds(c);
      const list = hrLines.slice(0, 15);
      if (hrLines.length > 15) list.push(`…and ${hrLines.length - 15} more. Open Compliance to see them all.`);
      await notify(c, { userIds: hr, event: 'compliance_digest', channels: ['in_app', 'email'], params: { count: hrLines.length, list: list.join('\n') } });
      hr.forEach((u) => notified.add(u));
    }
    await db.query('update compliance_reminders set sent = $3 where tenant_id = $1 and day = $2', [ctx.tenant.id, today, notified.size]);
    return notified.size;
  });
}
