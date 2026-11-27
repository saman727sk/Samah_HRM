/**
 * Compliance: documents with expiry dates, policies everyone accepts, statutory deadlines and trainings.
 * Clock: Wed 2026-03-04 10:00 Asia/Karachi. Demo: E001 HR, E002 Bilal manages E003 Ali and E004 Ayesha.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import { buildApp } from '../src/api/app.js';
import { DEMO_PASSWORD } from '../seed/demo.js';
import * as c from '../src/services/compliance.js';
import { runTenantJobs } from '../src/services/jobs.js';
import { listNotifications } from '../src/services/notifications.js';
import { deleteEmployee } from '../src/services/employees.js';

describe('compliance', () => {
  let t, hr, bilal, ali, ayesha, other;
  before(async () => {
    t = await setup();
    [hr, bilal, ali, ayesha, other] = [t.hr, await t.as('E002'), await t.as('E003'), await t.as('E004'), await t.as('E006')];
  });
  after(() => t.close());

  test('documents: HR adds them; status by expiry; scope limits who sees what', async () => {
    await assert.rejects(c.createDocument(ali, { employeeId: t.emp('E003'), docType: 'cnic' }), /Only HR/);
    await assert.rejects(c.createDocument(hr, { employeeId: t.emp('E003'), docType: 'other' }), /name/);
    await assert.rejects(c.createDocument(hr, { employeeId: t.emp('E003'), docType: 'visa', issuedOn: '2026-05-01', expiresOn: '2026-04-01' }), /before the issue/);
    await c.createDocument(hr, { employeeId: t.emp('E003'), docType: 'passport', docNumber: 'AB123', expiresOn: '2026-03-20' });
    await c.createDocument(hr, { employeeId: t.emp('E004'), docType: 'visa', expiresOn: '2026-02-28' });
    await c.createDocument(hr, { employeeId: t.emp('E006'), docType: 'cnic', expiresOn: '2030-01-01' });
    await c.createDocument(hr, { employeeId: t.emp('E006'), docType: 'contract' });

    const all = await c.listDocuments(hr, {});
    assert.deepEqual(all.counts, { expired: 1, expiring: 1, valid: 2, total: 4 });
    assert.equal((await c.listDocuments(hr, { status: 'attention' })).documents.length, 2);

    const team = await c.listDocuments(bilal, {});
    assert.deepEqual(team.documents.map((d) => d.employee_code).sort(), ['E003', 'E004']);
    const mine = await c.listDocuments(ali, {});
    assert.equal(mine.documents.length, 1);
    assert.equal(mine.documents[0].status, 'expiring');
    assert.equal(mine.documents[0].days_left, 16);
    await assert.rejects(c.listDocuments(ali, { scope: 'team' }), /Only managers/);
    await assert.rejects(c.listDocuments(bilal, { scope: 'company' }), /Only HR/);
    assert.equal((await c.listDocuments(ali, { employeeId: t.emp('E004') })).documents.length, 0, "can't look up a colleague");
  });

  test('document scans: HR uploads PDFs / pictures; the person, their manager and HR can download', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% test scan\n'.padEnd(700 * 1024, 'x')); // more than one 512 KB chunk
    const doc = (await c.listDocuments(hr, {})).documents.find((d) => d.employee_code === 'E003');
    await assert.rejects(c.addDocumentFile(ali, doc.id, { fileName: 'scan.pdf', dataUrl: pdf.toString('base64') }), /Only HR/);
    await assert.rejects(c.addDocumentFile(hr, doc.id, { fileName: 'scan.exe', dataUrl: pdf.toString('base64') }), /PDF or a picture/);
    await assert.rejects(c.addDocumentFile(hr, doc.id, { fileName: 'fake.pdf', dataUrl: Buffer.from('hello').toString('base64') }), /real \.pdf/);
    const f = await c.addDocumentFile(hr, doc.id, { fileName: 'passport.pdf', dataUrl: `data:application/pdf;base64,${pdf.toString('base64')}` });
    assert.equal(f.size_bytes, pdf.length);

    const listed = (await c.listDocuments(ali, {})).documents[0];
    assert.deepEqual(listed.files.map((x) => x.file_name), ['passport.pdf']);
    assert.ok((await c.summary(ali, {})).mine.documents[0].files.length === 1);
    for (const who of [ali, bilal, hr]) assert.ok((await c.getDocumentFile(who, f.id)).buffer.equals(pdf));
    await assert.rejects(c.getDocumentFile(ayesha, f.id), /not found/i, 'a colleague cannot download it');
    await assert.rejects(c.getDocumentFile(other, f.id), /not found/i);
    await assert.rejects(c.deleteDocumentFile(ali, f.id), /Only HR/);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
    for (let i = 0; i < 4; i += 1) await c.addDocumentFile(hr, doc.id, { fileName: `p${i}.png`, dataUrl: png });
    await assert.rejects(c.addDocumentFile(hr, doc.id, { fileName: 'p5.png', dataUrl: png }), /at most 5/);
    await c.deleteDocumentFile(hr, f.id);
    await assert.rejects(c.getDocumentFile(hr, f.id), /not found/i);
    assert.equal((await t.db.one('select count(*)::int as n from compliance_document_file_chunks where file_id = $1', [f.id])).n, 0);

    const temp = await c.createDocument(hr, { employeeId: t.emp('E004'), docType: 'medical' });
    await c.addDocumentFile(hr, temp.id, { fileName: 'm.png', dataUrl: png });
    await c.deleteDocument(hr, temp.id);
    assert.equal((await t.db.one('select count(*)::int as n from compliance_document_files where document_id = $1', [temp.id])).n, 0, 'files go with the document');
  });

  test('policies: everyone is asked; accepting; a new version asks again; archive and delete rules', async () => {
    await assert.rejects(c.createPolicy(bilal, { title: 'x', body: 'y' }), /Only HR/);
    const p = await c.createPolicy(hr, { title: 'Code of conduct', body: 'Be kind.' });
    assert.ok((await listNotifications(ali)).some((n) => n.event === 'policy_published' && /Code of conduct/.test(n.title)));

    let s = await c.summary(ali, {});
    assert.equal(s.scope, 'me');
    assert.deepEqual(s.mine.policies.map((x) => x.title), ['Code of conduct']);
    await c.acknowledgePolicy(ali, p.id);
    await c.acknowledgePolicy(ali, p.id); // twice is fine
    s = await c.summary(ali, {});
    assert.equal(s.mine.policies.length, 0);

    const detail = await c.getPolicy(bilal, p.id);
    assert.deepEqual(detail.people.filter((x) => x.accepted).map((x) => x.employee_code), ['E003']);
    assert.equal(detail.people.length, 2, 'a manager sees their team only');
    const list = await c.listPolicies(hr, {});
    assert.equal(list[0].stats.accepted, 1);

    await c.updatePolicy(hr, p.id, { body: 'Be kind. (typo fixed)' });
    assert.equal((await c.getPolicy(ali, p.id)).accepted, true, 'a correction keeps acceptances');
    await c.updatePolicy(hr, p.id, { body: 'Be kind and on time.', askAgain: true });
    const v2 = await c.getPolicy(ali, p.id);
    assert.equal(v2.version, 2);
    assert.equal(v2.accepted, false);
    assert.equal((await c.summary(ali, {})).mine.policies[0].acceptedOlder, true);
    assert.ok((await listNotifications(ali)).some((n) => n.event === 'policy_updated'));

    await assert.rejects(c.deletePolicy(hr, p.id), /Archive it instead/);
    await c.setPolicyStatus(hr, p.id, { status: 'archived' });
    await assert.rejects(c.getPolicy(ali, p.id), /not found/i);
    assert.equal((await c.listPolicies(ali, {})).length, 0);
    await c.setPolicyStatus(hr, p.id, { status: 'active' });
    const draft = await c.createPolicy(hr, { title: 'Oops', body: 'Wrong one' });
    await c.deletePolicy(hr, draft.id);
  });

  test('document requests and employee uploads stay private through HR review and resubmission', async () => {
    const file = { fileName: 'id.pdf', dataUrl: Buffer.from('%PDF-1.4\nscan').toString('base64') };
    const input = { employeeId: t.emp('E003'), docType: 'cnic', notes: 'Upload both sides in one PDF.' };
    await assert.rejects(c.requestDocument(ali, input), /Only HR/);
    const request = await c.requestDocument(hr, input);
    assert.equal(request.review_status, 'requested');
    assert.ok((await c.summary(ali, {})).mine.documents.some((d) => d.id === request.id));
    assert.ok((await listNotifications(ali)).some((n) => n.event === 'document_requested'));
    await assert.rejects(c.submitDocument(ayesha, { ...file, documentId: request.id }), /not found/i);
    await assert.rejects(c.submitDocument(ali, { documentId: request.id, fileName: 'fake.pdf' }), /empty/);
    await c.submitDocument(ali, { ...file, documentId: request.id });
    const queued = async () => (await c.listDocuments(hr, { status: 'review' })).documents.find((d) => d.id === request.id);
    const first = (await queued()).files[0].id;
    assert.ok(await c.getDocumentFile(ali, first));
    assert.ok(await c.getDocumentFile(hr, first));
    assert.ok(!(await c.listDocuments(bilal, {})).documents.some((d) => d.id === request.id));
    await assert.rejects(c.getDocumentFile(bilal, first), /not found/i);
    await assert.rejects(c.reviewDocument(ali, request.id, { decision: 'verified', fileId: first }), /Only HR/);
    await assert.rejects(c.submitDocument(ali, { ...file, documentId: request.id }), /not awaiting/);
    await c.reviewDocument(hr, request.id, { decision: 'changes_requested', note: 'Please include the back.', fileId: first });
    assert.equal((await c.listDocuments(ali, {})).documents.find((d) => d.id === request.id).review_note, 'Please include the back.');
    await c.submitDocument(ali, { ...file, documentId: request.id });
    const next = (await queued()).files[0].id;
    await assert.rejects(c.getDocumentFile(hr, first), /not found/i);
    await assert.rejects(c.reviewDocument(hr, request.id, { decision: 'verified', fileId: first }), /Refresh/);
    assert.equal((await c.reviewDocument(hr, request.id, { decision: 'verified', fileId: next })).review_status, 'verified');
    assert.ok((await listNotifications(hr)).some((n) => n.event === 'document_submitted'));
    assert.ok((await listNotifications(ali)).some((n) => n.event === 'document_reviewed'));

    const standalone = await c.submitDocument(ali, { ...file, employeeId: t.emp('E004'), docType: 'contract' });
    assert.equal(standalone.employee_id, t.emp('E003'));
    assert.equal(standalone.review_status, 'submitted');
    await c.deleteDocument(hr, standalone.id);
    await c.deleteDocument(hr, request.id);
  });

  test('obligations: HR only; completing a monthly one creates the next month', async () => {
    await assert.rejects(c.listObligations(bilal, {}), /Only HR/);
    const o = await c.createObligation(hr, { title: 'EOBI contribution', category: 'eobi', frequency: 'monthly', dueDate: '2026-03-15' });
    await c.createObligation(hr, { title: 'Trade licence renewal', category: 'license', dueDate: '2026-02-20' });
    let l = await c.listObligations(hr, {});
    assert.equal(l.counts.overdue, 1);
    assert.equal(l.counts.due_soon, 1);
    assert.ok(l.obligations.find((x) => x.title === 'Trade licence renewal').overdue);

    await assert.rejects(c.completeObligation(hr, o.id, { completedOn: '2026-03-10' }), /future/);
    const r = await c.completeObligation(hr, o.id, { reference: 'CH-1001' });
    assert.equal(r.done.status, 'done');
    assert.equal(r.next.due_date, '2026-04-15');
    await assert.rejects(c.completeObligation(hr, o.id, {}), /already/);
    await c.reopenObligation(hr, o.id);
    const again = await c.completeObligation(hr, o.id, {});
    assert.equal(again.next, null, 'the next one is not created twice');
    l = await c.listObligations(hr, { status: 'all' });
    assert.equal(l.obligations.filter((x) => x.title === 'EOBI contribution').length, 2);
  });

  test('trainings: matrix of missing / valid / expiring; validity sets the expiry', async () => {
    const fire = await c.createTraining(hr, { title: 'Fire safety', validityMonths: 12 });
    const optional = await c.createTraining(hr, { title: 'Excel basics', mandatory: false });
    await assert.rejects(c.createTraining(hr, { title: 'Bad', validityMonths: 0 }), /1 to 120/);
    await assert.rejects(c.recordTraining(hr, fire.id, { employeeIds: [t.emp('E003')], completedOn: '2026-04-01' }), /future/);
    const rec = await c.recordTraining(hr, fire.id, { employeeIds: [t.emp('E003')], completedOn: '2025-03-20' });
    assert.equal(rec.expiresOn, '2026-03-19');
    await c.recordTraining(hr, fire.id, { employeeIds: [t.emp('E004')], completedOn: '2026-03-01' });

    const m = await c.trainingMatrix(bilal, {});
    const cell = (code, id) => m.people.find((p) => p.employee_code === code).cells[id];
    assert.equal(cell('E003', fire.id).status, 'expiring');
    assert.equal(cell('E004', fire.id).status, 'valid');
    assert.equal(cell('E003', optional.id).status, 'not_required');
    const hrMatrix = await c.trainingMatrix(hr, {});
    const fireRow = hrMatrix.trainings.find((x) => x.id === fire.id);
    assert.equal(fireRow.totals.missing, hrMatrix.people.length - 2);

    const mine = (await c.summary(ali, {})).mine.trainings;
    assert.deepEqual(mine.map((x) => [x.title, x.status]), [['Fire safety', 'expiring']]);
    await assert.rejects(c.deleteTraining(hr, fire.id), /Switch it off/);
    await c.deleteTraining(hr, optional.id);
    assert.equal((await c.trainingHistory(ali, fire.id, t.emp('E003'))).length, 1);
    await assert.rejects(c.trainingHistory(ali, fire.id, t.emp('E004')), /not found/i);
  });

  test('summary: HR sees the company with obligations; a manager sees the team', async () => {
    const s = await c.summary(hr, {});
    assert.equal(s.scope, 'company');
    assert.equal(s.documents.expired, 1);
    assert.equal(s.documents.expiring, 1);
    assert.ok(s.obligations.overdue >= 1);
    assert.ok(s.policies.pending > 0);
    assert.ok(s.attention > 0);
    const m = await c.summary(bilal, {});
    assert.equal(m.scope, 'team');
    assert.equal(m.obligations, null);
    assert.equal(m.documents.expired + m.documents.expiring, 2);
  });

  test('morning reminders: the person at 30 / 7 / 0 days, HR gets one list, once a day', async () => {
    // Ali's passport expires 2026-03-20: 7 days before is 2026-03-13.
    t.at('2026-03-13 07:00');
    assert.equal((await runTenantJobs(t.db, t.clock, t.tenant)).complianceReminders, 0, 'not before 08:00');
    t.at('2026-03-13 08:30');
    const n = (await runTenantJobs(t.db, t.clock, t.tenant)).complianceReminders;
    assert.ok(n >= 2);
    const note = (await listNotifications(ali)).find((x) => x.event === 'document_expiring');
    assert.match(note.title, /Passport expires in 7 days/);
    const digest = (await listNotifications(hr)).find((x) => x.event === 'compliance_digest');
    assert.match(digest.body, /Ali.*Passport/);
    assert.equal((await runTenantJobs(t.db, t.clock, t.tenant)).complianceReminders, 0, 'once a day');
    t.at('2026-03-04 10:00');
  });

  test('API: routes, module switch and an employee added by mistake can still be deleted', async () => {
    const app = buildApp({ db: t.db, clock: t.clock, jwtSecret: 'test-secret' });
    const login = async (email) => (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } })).json().token;
    const emailOf = async (code) => (await t.db.one('select u.email from users u join employees e on e.user_id = u.id where e.id = $1', [t.emp(code)])).email;
    const token = await login(await emailOf('E003'));
    const res = await app.inject({ method: 'GET', url: '/api/compliance/summary', headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().scope, 'me');
    const denied = await app.inject({ method: 'POST', url: '/api/compliance/policies', headers: { authorization: `Bearer ${token}` }, payload: { title: 'x', body: 'y' } });
    assert.equal(denied.statusCode, 403);
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${token}` } });
    assert.ok(me.json().modules.includes('compliance'));
    const headers = { authorization: `Bearer ${token}` };
    const hrHeaders = { authorization: `Bearer ${await login(await emailOf('E001'))}` };
    const request = await app.inject({ method: 'POST', url: '/api/compliance/documents/request', headers: hrHeaders,
      payload: { employeeId: t.emp('E003'), docType: 'passport' } });
    assert.equal(request.statusCode, 201);
    const documentId = request.json().id;
    const upload = await app.inject({ method: 'POST', url: '/api/compliance/documents/submit', headers,
      payload: { documentId, fileName: 'passport.pdf', dataUrl: Buffer.from('%PDF-1.4').toString('base64') } });
    assert.equal(upload.statusCode, 201);
    const queue = await app.inject({ method: 'GET', url: '/api/compliance/documents?status=review', headers: hrHeaders });
    const [{ files: [{ id: fileId }] }] = queue.json().documents;
    const file = await app.inject({ method: 'GET', url: `/api/compliance/files/${fileId}`, headers: hrHeaders });
    assert.equal(file.statusCode, 200);
    assert.equal(file.body, '%PDF-1.4');
    const reviewed = await app.inject({ method: 'POST', url: `/api/compliance/documents/${documentId}/review`, headers: hrHeaders,
      payload: { decision: 'verified', fileId } });
    assert.equal(reviewed.statusCode, 200);
    assert.equal(reviewed.json().review_status, 'verified');
    await app.close();

    const fresh = await t.db.one(`insert into employees (tenant_id, employee_code, full_name, email, status, joining_date)
      select tenant_id, 'TMP1', 'Mistake Person', 'mistake@example.com', 'active', joining_date from employees where id = $1 returning id`, [t.emp('E003')]);
    await c.createDocument(hr, { employeeId: fresh.id, docType: 'cnic', expiresOn: '2030-01-01' });
    await deleteEmployee(hr, fresh.id);
    assert.equal((await t.db.one('select count(*)::int as n from compliance_documents where employee_id = $1', [fresh.id])).n, 0);

    await t.db.query(`update feature_flags set enabled = false where tenant_id = $1 and module_key = 'compliance'`, [t.tenant.id]);
    await assert.rejects(c.summary(ali, {}), /switched off/);
    await t.db.query(`update feature_flags set enabled = true where tenant_id = $1 and module_key = 'compliance'`, [t.tenant.id]);
  });
});
