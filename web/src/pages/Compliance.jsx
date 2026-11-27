import { useState } from 'react';
import { del, download, get, patch, post, qs } from '../lib/api.js';
import { navigate, useApp } from '../lib/app.jsx';
import { fmtDate } from '../lib/format.js';
import { useConfirm } from '../components/confirm.jsx';
import { PageHead } from '../components/Layout.jsx';
import { Alert, Button, Card, Empty, ErrorBox, Icon, Input, Loading, Modal, Stat, Switch, Tabs, useLoad } from '../components/ui.jsx';

/**
 * Compliance: employees' documents with expiry dates, policies everyone accepts, statutory deadlines
 * (HR only) and mandatory trainings. HR manages everything, a manager sees their team, an employee
 * sees their own. ?tab=documents|policies|trainings|deadlines and ?policy=<id> open a part directly.
 */
const STATE = {
  valid: ['good', 'Valid', 'check'], expiring: ['warn', 'Expiring soon', 'clock'], expired: ['bad', 'Expired', 'alert'],
  missing: ['bad', 'Not done', 'x'], not_required: ['', 'Optional', 'info'],
};
export function ComplianceBadge({ status, days }) {
  const [kind, label, icon] = STATE[status] ?? ['', status, 'info'];
  const extra = status === 'expiring' && days != null ? ` · ${days === 0 ? 'today' : `${days}d`}` : '';
  return <span className={`badge ${kind}`}><Icon name={icon} size={12} />{label}{extra}</span>;
}
const date = (ymd) => (ymd ? fmtDate(ymd) : '—');

/* Scans / PDFs attached to documents. */
const MAX_FILE_MB = 10;
const MAX_FILES = 5;
const ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp';
const fileSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(file);
});
/** Uploads files to a document one by one; returns the error messages (empty when all went up). */
async function uploadFiles(documentId, files) {
  const errors = [];
  for (const file of files) {
    if (file.size > MAX_FILE_MB * 1048576) { errors.push(`${file.name}: larger than ${MAX_FILE_MB} MB.`); continue; }
    try { await post(`/compliance/documents/${documentId}/files`, { fileName: file.name, dataUrl: await readAsDataUrl(file) }); }
    catch (e) { errors.push(`${file.name}: ${e.message}`); }
  }
  return errors;
}

/** A document's files as download links; HR can also add and remove them. */
function DocFiles({ doc, canEdit, onChanged }) {
  const { toast } = useApp();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const files = doc.files ?? [];
  const open = (f) => download(`/compliance/files/${f.id}`, f.file_name).catch((e) => toast(e.message, 'bad'));
  const add = async (e) => {
    const chosen = [...e.target.files];
    e.target.value = '';
    if (!chosen.length) return;
    if (files.length + chosen.length > MAX_FILES) { toast(`A document can have at most ${MAX_FILES} files.`, 'bad'); return; }
    setBusy(true);
    const errors = await uploadFiles(doc.id, chosen);
    setBusy(false);
    if (errors.length) toast(errors.join(' '), 'bad'); else toast(chosen.length === 1 ? 'File uploaded.' : `${chosen.length} files uploaded.`);
    onChanged?.();
  };
  const remove = async (f) => {
    if (!(await confirm({ title: `Remove ${f.file_name}?`, message: 'The file is deleted for good.', confirmLabel: 'Remove', danger: true }))) return;
    try { await del(`/compliance/files/${f.id}`); toast('File removed.'); onChanged?.(); } catch (e) { toast(e.message, 'bad'); }
  };
  if (!files.length && !canEdit) return <span className="muted">—</span>;
  return (
    <div className="stack" style={{ gap: 4 }}>
      {files.map((f) => (
        <span key={f.id} className="row nowrap" style={{ gap: 4 }}>
          <button type="button" className="link small" title={`Download ${f.file_name} (${fileSize(f.size_bytes)})`} onClick={() => open(f)}>
            <Icon name={f.mime === 'application/pdf' ? 'file' : 'eye'} size={13} /> {f.file_name.length > 22 ? `${f.file_name.slice(0, 19)}…` : f.file_name}
          </button>
          {canEdit && <button type="button" className="icon-btn" aria-label={`Remove ${f.file_name}`} title="Remove" onClick={() => remove(f)}><Icon name="x" size={13} /></button>}
        </span>
      ))}
      {canEdit && files.length < MAX_FILES && (
        <label className="link small" style={{ cursor: busy ? 'wait' : 'pointer' }}>
          <input type="file" accept={ACCEPT} multiple hidden disabled={busy} onChange={add} />
          <Icon name="paperclip" size={13} /> {busy ? 'Uploading…' : 'Attach scan'}
        </label>
      )}
    </div>
  );
}

export default function Compliance({ query = {} }) {
  const { isHr, isManager } = useApp();
  const tabs = [
    { value: 'overview', label: 'Overview' },
    { value: 'documents', label: 'Documents' },
    { value: 'policies', label: 'Policies' },
    { value: 'trainings', label: 'Trainings' },
    ...(isHr ? [{ value: 'deadlines', label: 'Statutory deadlines' }] : []),
  ];
  const tab = tabs.some((x) => x.value === query.tab) ? query.tab : 'overview';
  const go = (v) => navigate(`/compliance${v === 'overview' ? '' : `?tab=${v}`}`);
  const subtitle = isHr ? 'Documents, policies, legal deadlines and trainings for the whole company.'
    : isManager ? 'Your own compliance, and your team’s documents, policies and trainings.'
      : 'Your documents, the policies to accept and your trainings.';
  return (
    <div className="stack lg">
      <PageHead title="Compliance" subtitle={subtitle} />
      <Tabs tabs={tabs} value={tab} onChange={go} />
      {tab === 'overview' && <Overview go={go} />}
      {tab === 'documents' && <Documents key={`${query.scope ?? ''}:${query.status ?? ''}`} initialScope={query.scope} initialStatus={query.status} />}
      {tab === 'policies' && <Policies openId={query.policy} />}
      {tab === 'trainings' && <Trainings />}
      {tab === 'deadlines' && isHr && <Deadlines />}
    </div>
  );
}

/* --------------------------------------------------------------- overview */

function Overview({ go }) {
  const { isHr, isManager } = useApp();
  const team = isHr || isManager;
  const { data, error, loading } = useLoad(() => get('/compliance/summary'), []);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  const s = data;
  return (
    <div className="stack lg">
      {s.mine && <MyCompliance mine={s.mine} />}
      {team && (
        <Card title={isHr ? 'Company' : 'My team'}>
          {s.attention === 0 && <Alert kind="good">Everything is up to date.</Alert>}
          <div className="grid stats" style={{ marginTop: s.attention === 0 ? 12 : 0 }}>
            <Stat icon="alert" label="Documents expired" value={s.documents.expired} />
            <Stat icon="clock" label={`Expiring in ${s.warnDays} days`} value={s.documents.expiring} />
            <Stat icon="file" label="Policy acceptances missing" value={s.policies.pending} sub={`${s.policies.people_pending} people · ${s.policies.active} active policies`} />
            <Stat icon="check" label="Trainings missing / expired" value={s.trainings.missing + s.trainings.expired} sub={`${s.trainings.expiring} expiring soon`} />
            {s.obligations && <Stat icon="calendar" label="Deadlines overdue" value={s.obligations.overdue} sub={`${s.obligations.due_soon} due in 14 days`} />}
          </div>
          <div className="row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
            <Button size="sm" onClick={() => go('documents')}>Documents</Button>
            <Button size="sm" onClick={() => go('policies')}>Policies</Button>
            <Button size="sm" onClick={() => go('trainings')}>Trainings</Button>
            {s.obligations && <Button size="sm" onClick={() => go('deadlines')}>Statutory deadlines</Button>}
          </div>
        </Card>
      )}
    </div>
  );
}

/** What I have to do: policies to accept, my documents and trainings that need attention. */
export function MyCompliance({ mine }) {
  const todo = mine.policies.length + mine.documents.length + mine.trainings.length;
  return (
    <Card title="My compliance" actions={<a className="btn sm" href="#/compliance?tab=documents&scope=me">My documents</a>}>
      {todo === 0 ? <Alert kind="good">You're all set: no policies to accept and nothing expiring.</Alert> : (
        <div className="stack">
          {mine.policies.length > 0 && (
            <div>
              <h3 className="small muted" style={{ margin: '0 0 6px' }}>Policies to read and accept</h3>
              <table className="table"><tbody>{mine.policies.map((p) => (
                <tr key={p.id}><td><a href={`#/compliance?tab=policies&policy=${p.id}`}><strong>{p.title}</strong></a>
                  {p.acceptedOlder && <span className="small muted"> · updated, please accept again</span>}</td>
                  <td className="num"><a className="btn sm primary" href={`#/compliance?tab=policies&policy=${p.id}`}>Read &amp; accept</a></td></tr>
              ))}</tbody></table>
            </div>
          )}
          {mine.documents.length > 0 && (
            <div>
              <h3 className="small muted" style={{ margin: '0 0 6px' }}>My documents</h3>
              <table className="table"><tbody>{mine.documents.map((d) => (
                <tr key={d.id}><td>{d.label}{d.doc_number ? <span className="small muted"> · {d.doc_number}</span> : null}</td>
                  <td>{date(d.expires_on)}</td><td>{d.files?.length ? <DocFiles doc={d} /> : null}</td>
                  <td className="num">{awaitingUpload(d)
                    ? <a className="btn sm primary" href="#/compliance?tab=documents&scope=me">{REVIEW_LABELS[d.review_status][1]}</a>
                    : <ComplianceBadge status={d.status} days={d.days_left} />}</td></tr>
              ))}</tbody></table>
            </div>
          )}
          {mine.trainings.length > 0 && (
            <div>
              <h3 className="small muted" style={{ margin: '0 0 6px' }}>My trainings</h3>
              <table className="table"><tbody>{mine.trainings.map((tr) => (
                <tr key={tr.id}><td>{tr.title}</td><td>{tr.expires_on ? `Valid until ${date(tr.expires_on)}` : ''}</td>
                  <td className="num"><ComplianceBadge status={tr.status} /></td></tr>
              ))}</tbody></table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/* -------------------------------------------------------------- documents */

const REVIEW_LABELS = {
  requested: ['warn', 'Upload requested'],
  submitted: ['warn', 'Pending review'],
  verified: ['good', 'Verified'],
  changes_requested: ['bad', 'Changes requested'],
};
const awaitingUpload = (doc) => ['requested', 'changes_requested'].includes(doc.review_status);

function Documents({ initialScope, initialStatus }) {
  const { isHr, isManager, session, toast } = useApp();
  const confirm = useConfirm();
  const [status, setStatus] = useState(isHr && initialStatus === 'review' ? 'review' : 'all');
  const [type, setType] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null);
  const [reviewing, setReviewing] = useState(null);
  const [scope, setScope] = useState(initialScope === 'me' ? 'me' : '');
  const { data, error, loading, reload } = useLoad(() => get(`/compliance/documents${qs({ status, type: type || undefined, scope: scope || undefined })}`), [status, type, scope]);
  const team = scope !== 'me' && (isHr || isManager);
  const rows = (data?.documents ?? []).filter((d) => !q || `${d.employee_name} ${d.employee_code} ${d.label} ${d.doc_number ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const remove = async (d) => {
    if (!(await confirm({ title: `Delete ${d.label} of ${d.employee_name}?`, message: 'The record is removed for good.', confirmLabel: 'Delete', danger: true }))) return;
    try { await del(`/compliance/documents/${d.id}`); toast('Document deleted.'); reload(); } catch (e) { toast(e.message, 'bad'); }
  };
  const c = data?.counts;
  return (
    <div className="stack lg">
      {c && team && status !== 'review' && (
        <div className="grid stats">
          <Stat icon="alert" label="Expired" value={c.expired} />
          <Stat icon="clock" label="Expiring in 30 days" value={c.expiring} />
          <Stat icon="check" label="Valid" value={c.valid} />
          <Stat icon="file" label="All documents" value={c.total} />
        </div>
      )}
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div className="tabs" role="tablist">
          {[['all', 'All'], ['attention', 'Needs attention'], ['expired', 'Expired'], ['expiring', 'Expiring'], ['valid', 'Valid'], ...(isHr && team ? [['review', 'Pending review']] : [])].map(([v, l]) => (
            <button key={v} role="tab" className="tab" aria-selected={status === v} onClick={() => setStatus(v)}>{l}</button>
          ))}
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {(isHr || isManager) && session.employee && <Input as="select" aria-label="Whose documents" value={scope} onChange={(e) => { setScope(e.target.value); setQ(''); setStatus('all'); }}>
            <option value="">{isHr ? 'Company documents' : 'Team documents'}</option><option value="me">My documents</option>
          </Input>}
          {team && <div style={{ minWidth: 200 }}><Input placeholder="Search name or number" aria-label="Search documents" value={q} onChange={(e) => setQ(e.target.value)} /></div>}
          <div style={{ minWidth: 180 }}>
            <Input as="select" aria-label="Document type" value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All types</option>
              {Object.entries(data?.types ?? {}).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Input>
          </div>
          {isHr && team && <Button onClick={() => setEditing({ mode: 'add' })}>Add document</Button>}
          {isHr && team && <Button kind="primary" onClick={() => setEditing({ mode: 'request' })}>Request document</Button>}
          {session.employee && (!isHr || !team) && <Button kind="primary" disabled={!data} onClick={() => setEditing({ mode: 'upload' })}>Upload document</Button>}
        </div>
      </div>
      <Card className="flush">
        {loading ? <Loading /> : error ? <ErrorBox error={error} /> : rows.length === 0
          ? <Empty>{status === 'review' ? 'No documents are pending review.' : 'No documents match this view.'}</Empty>
          : (
            <div className="table-wrap"><table className="table">
              <thead><tr>{team && <th>Person</th>}<th>Document</th><th>Number</th><th>Issued</th><th>Expires</th><th>Expiry status</th><th>Review</th><th>Scan</th>{isHr && <th />}</tr></thead>
              <tbody>{rows.map((d) => (
                <tr key={d.id}>
                  {team && <td>{d.employee_name}<div className="small muted">{d.department ?? d.employee_code}</div></td>}
                  <td>{d.label}{d.title && d.doc_type !== 'other' && <div className="small">{d.title}</div>}{d.notes && <div className="small muted">{d.notes}</div>}</td>
                  <td>{d.doc_number ?? '—'}</td>
                  <td className="nowrap">{date(d.issued_on)}</td>
                  <td className="nowrap">{d.expires_on ? date(d.expires_on) : <span className="muted">No expiry</span>}</td>
                  <td>{(!d.review_status || d.expires_on) && <ComplianceBadge status={d.status} days={d.days_left} />}</td>
                  <td>{REVIEW_LABELS[d.review_status] && <span className={`badge ${REVIEW_LABELS[d.review_status][0]}`}>{REVIEW_LABELS[d.review_status][1]}</span>}
                    {d.review_note && <div className="small">{d.review_note}</div>}
                    {isHr && d.review_status === 'submitted' && <div><Button size="sm" onClick={() => setReviewing(d)}>Review</Button></div>}
                  </td>
                  <td><DocFiles doc={d} canEdit={isHr && !d.review_status} onChanged={reload} />
                    {d.employee_id === session.employee?.id && awaitingUpload(d) &&
                      <Button size="sm" onClick={() => setEditing({ mode: 'upload', doc: d })}>{d.review_status === 'requested' ? 'Upload' : 'Replace file'}</Button>}
                  </td>
                  {isHr && <td className="num nowrap">
                    <button className="icon-btn" aria-label="Edit" title="Edit" onClick={() => setEditing({ mode: 'edit', doc: d })}><Icon name="edit" /></button>
                    <button className="icon-btn" aria-label="Delete" title="Delete" onClick={() => remove(d)}><Icon name="trash" /></button></td>}
                </tr>
              ))}</tbody>
            </table></div>
          )}
      </Card>
      {editing && <DocumentDialog {...editing} types={data?.types ?? {}} onClose={() => setEditing(null)} onDone={() => {
        if (editing.mode === 'upload') {
          setScope('me'); setStatus('all'); setType(''); setQ('');
        }
        setEditing(null); reload();
      }} />}
      {reviewing && <ReviewDocumentDialog doc={reviewing} onClose={() => setReviewing(null)} onDone={() => { setReviewing(null); reload(); }} />}
    </div>
  );
}

function DocumentDialog({ mode, doc, types, onClose, onDone }) {
  const { toast } = useApp();
  const upload = mode === 'upload';
  const request = mode === 'request';
  const replacement = upload && !!doc;
  const fixed = !!doc?.review_status;
  const { data: people } = useLoad(() => get('/compliance/people'), []);
  const [f, setF] = useState(doc
    ? { employeeId: doc.employee_id, docType: doc.doc_type, title: doc.title ?? '', docNumber: doc.doc_number ?? '', issuedOn: doc.issued_on ?? '', expiresOn: doc.expires_on ?? '', notes: doc.notes ?? '' }
    : { employeeId: '', docType: 'cnic', title: '', docNumber: '', issuedOn: '', expiresOn: '', notes: '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState([]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const room = upload ? 1 : fixed || request ? 0 : MAX_FILES - (doc?.files?.length ?? 0);
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      if (upload) {
        const file = files[0];
        if (file.size > MAX_FILE_MB * 1048576) throw new Error(`Files must be ${MAX_FILE_MB} MB or smaller.`);
        await post('/compliance/documents/submit', {
          ...(replacement ? { documentId: doc.id } : f),
          fileName: file.name, dataUrl: await readAsDataUrl(file),
        });
        toast('Document submitted for HR review.');
        onDone();
        return;
      }
      const saved = request ? await post('/compliance/documents/request', f)
        : doc ? await patch(`/compliance/documents/${doc.id}`, f) : await post('/compliance/documents', f);
      const errors = files.length ? await uploadFiles(saved.id, files) : [];
      if (errors.length) toast(`Document saved, but some files were not uploaded: ${errors.join(' ')}`, 'bad');
      else toast(request ? 'Document requested.' : doc ? 'Document updated.' : 'Document added.');
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal title={upload ? (doc ? `Upload ${doc.label}` : 'Upload document') : request ? 'Request document' : doc ? 'Edit document' : 'Add document'} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="check"
        disabled={busy || (upload ? !files.length : !f.employeeId)} onClick={save}>
        {upload ? 'Submit for review' : request ? 'Send request' : 'Save'}
      </Button></>}>
      <div className="stack">
        {!upload && <Input as="select" label="Employee" value={f.employeeId} onChange={set('employeeId')} required disabled={fixed}>
          <option value="">Choose…</option>
          {doc && !(people ?? []).some((p) => p.id === doc.employee_id) && <option value={doc.employee_id}>{doc.employee_name}</option>}
          {(people ?? []).filter((p) => !request || p.user_id).map((p) => <option key={p.id} value={p.id}>{p.full_name} ({p.employee_code})</option>)}
        </Input>}
        {!replacement && <div className="form-grid">
          <Input as="select" label="Type" value={f.docType} onChange={set('docType')} disabled={fixed}>
            {Object.entries(types).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Input>
          <Input label={f.docType === 'other' ? 'Name of the document' : 'Detail (optional)'} value={f.title} onChange={set('title')} maxLength={120}
            placeholder={f.docType === 'other' ? 'e.g. NTN certificate' : 'e.g. UAE residence visa'} />
          {!request && <><Input label="Document number" value={f.docNumber} onChange={set('docNumber')} maxLength={100} />
          <Input label="Issued on" type="date" value={f.issuedOn} onChange={set('issuedOn')} />
          <Input label="Expires on" type="date" value={f.expiresOn} onChange={set('expiresOn')} help="Leave empty if it never expires." />
          </>}
        </div>}
        {!replacement && <Input as="textarea" rows={2} label={request ? 'Instructions for the employee' : 'Notes'} value={f.notes} onChange={set('notes')} maxLength={1000} />}
        {replacement && (doc.review_note || doc.notes) && <p>{doc.review_note || doc.notes}</p>}
        {room > 0 && (
          <Input label={`Scan or PDF (up to ${room} ${room === 1 ? 'file' : 'files'}, ${MAX_FILE_MB} MB each)`} type="file" accept={ACCEPT} multiple={room > 1}
            onChange={(e) => setFiles([...e.target.files].slice(0, room))} help="PDF, JPG, PNG or WEBP." />
        )}
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}

function ReviewDocumentDialog({ doc, onClose, onDone }) {
  const { toast } = useApp();
  const [note, setNote] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const review = async (decision) => {
    setBusy(true); setError(null);
    try {
      await post(`/compliance/documents/${doc.id}/review`, { decision, note, fileId: doc.files[0]?.id });
      toast(decision === 'verified' ? 'Document verified.' : 'Changes requested.');
      onDone();
    } catch (e) { setError(e); setBusy(false); }
  };
  return (
    <Modal title={`Review ${doc.label}`} onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button disabled={busy || !note.trim()} onClick={() => review('changes_requested')}>Request changes</Button>
      <Button kind="primary" disabled={busy} onClick={() => review('verified')}>Verify document</Button>
    </>}>
      <div className="stack">
        <strong>{doc.employee_name}</strong>
        <DocFiles doc={doc} />
        <Input as="textarea" label="Note to the employee" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000}
          help="Required when requesting changes." />
        <ErrorBox error={error} />
      </div>
    </Modal>
  );
}

/* --------------------------------------------------------------- policies */

function Policies({ openId }) {
  const { isHr, isManager } = useApp();
  const team = isHr || isManager;
  const [status, setStatus] = useState('active');
  const [editing, setEditing] = useState(null);
  const { data, error, loading, reload } = useLoad(() => get(`/compliance/policies${qs({ status })}`), [status]);
  const open = (id) => navigate(`/compliance?tab=policies${id ? `&policy=${id}` : ''}`);
  return (
    <div className="stack lg">
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        {isHr ? (
          <div className="tabs" role="tablist">
            {[['active', 'In use'], ['archived', 'Archived']].map(([v, l]) => (
              <button key={v} role="tab" className="tab" aria-selected={status === v} onClick={() => setStatus(v)}>{l}</button>
            ))}
          </div>
        ) : <span />}
        {isHr && <Button kind="primary" icon="plus" onClick={() => setEditing({})}>New policy</Button>}
      </div>
      <Card className="flush">
        {loading && !data ? <Loading /> : error ? <ErrorBox error={error} /> : data.length === 0
          ? <Empty>{isHr ? 'No policies yet. Publish your code of conduct, leave policy, IT use policy… Everyone is asked to read and accept them.' : 'No policies to read yet.'}</Empty>
          : (
            <div className="table-wrap"><table className="table task-table">
              <thead><tr><th>Policy</th><th>Published</th>{team && <th>Accepted</th>}<th>{team ? 'You' : 'Status'}</th></tr></thead>
              <tbody>{data.map((p) => (
                <tr key={p.id} className="clickable" tabIndex={0} onClick={() => open(p.id)} onKeyDown={(e) => e.key === 'Enter' && open(p.id)}>
                  <td><strong>{p.title}</strong><div className="small muted">Version {p.version}</div></td>
                  <td className="nowrap">{fmtDate(p.published_at.slice(0, 10))}</td>
                  {team && <td className="nowrap">{p.stats ? <AcceptBar {...p.stats} /> : '—'}</td>}
                  <td>{p.accepted ? <span className="badge good"><Icon name="check" size={12} />Accepted</span>
                    : <span className="badge warn"><Icon name="clock" size={12} />{p.acceptedOlder ? 'Accept new version' : 'To accept'}</span>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
      </Card>
      {openId && <PolicyDetail key={openId} id={openId} onClose={() => open(null)} onChanged={reload} onEdit={(p) => { open(null); setEditing(p); }} />}
      {editing && <PolicyDialog policy={editing.id ? editing : null} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
    </div>
  );
}

const AcceptBar = ({ accepted, total }) => (
  <span className="row" style={{ gap: 8 }}>
    <span style={{ display: 'inline-block', width: 80, height: 6, borderRadius: 3, background: 'var(--surface-2)', overflow: 'hidden' }} aria-hidden="true">
      <span style={{ display: 'block', height: '100%', width: `${total ? (accepted / total) * 100 : 0}%`, background: 'var(--good, #12a150)' }} />
    </span>
    <span className="small">{accepted}/{total}</span>
  </span>
);

function PolicyDetail({ id, onClose, onChanged, onEdit }) {
  const { isHr, toast } = useApp();
  const confirm = useConfirm();
  const { data: p, error, reload } = useLoad(() => get(`/compliance/policies/${id}`), [id]);
  const [busy, setBusy] = useState(false);
  const [showPeople, setShowPeople] = useState('pending');
  const run = async (fn, msg) => {
    setBusy(true);
    try { await fn(); reload(); onChanged(); if (msg) toast(msg); } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const accept = () => run(() => post(`/compliance/policies/${id}/accept`), 'Thank you. Your acceptance is recorded.');
  const archive = (status) => run(() => post(`/compliance/policies/${id}/status`, { status }), status === 'archived' ? 'Policy archived.' : 'Policy restored.');
  const remove = async () => {
    if (!(await confirm({ title: `Delete "${p.title}"?`, message: 'Only a policy nobody accepted yet can be deleted.', confirmLabel: 'Delete', danger: true }))) return;
    try { await del(`/compliance/policies/${id}`); toast('Policy deleted.'); onChanged(); onClose(); } catch (e) { toast(e.message, 'bad'); }
  };
  if (error) return <Modal title="Policy" onClose={onClose}><ErrorBox error={error} /></Modal>;
  if (!p) return <Modal title="Policy" onClose={onClose}><Loading /></Modal>;
  const people = p.people?.filter((x) => (showPeople === 'pending' ? !x.accepted : x.accepted)) ?? [];
  return (
    <Modal wide title={p.title} onClose={onClose} footer={<>
      {isHr && <Button icon="edit" onClick={() => onEdit(p)}>Edit</Button>}
      {isHr && (p.status === 'active' ? <Button icon="history" disabled={busy} onClick={() => archive('archived')}>Archive</Button>
        : <Button icon="refresh" disabled={busy} onClick={() => archive('active')}>Restore</Button>)}
      {isHr && <Button icon="trash" kind="danger" onClick={remove}>Delete</Button>}
      {p.canAccept && !p.accepted && <Button kind="primary" icon="check" disabled={busy} onClick={accept}>I have read and accept this policy</Button>}
    </>}>
      <div className="stack">
        <div className="small muted">Version {p.version} · published {fmtDate(p.published_at.slice(0, 10))}{p.status === 'archived' ? ' · archived' : ''}</div>
        {p.accepted && <Alert kind="good">You accepted this version on {fmtDate(p.acknowledged_at.slice(0, 10))}.</Alert>}
        {!p.accepted && p.accepted_version && <Alert kind="warn">This policy changed since you accepted version {p.accepted_version}. Please read it again and accept it.</Alert>}
        <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6, maxHeight: 420, overflowY: 'auto', padding: 14, border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>{p.body}</div>
        {p.people && (
          <div className="stack">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>Who accepted version {p.version}</strong>
              <div className="tabs" role="tablist">
                <button role="tab" className="tab" aria-selected={showPeople === 'pending'} onClick={() => setShowPeople('pending')}>Not yet ({p.people.filter((x) => !x.accepted).length})</button>
                <button role="tab" className="tab" aria-selected={showPeople === 'done'} onClick={() => setShowPeople('done')}>Accepted ({p.people.filter((x) => x.accepted).length})</button>
              </div>
            </div>
            {people.length === 0 ? <Empty>{showPeople === 'pending' ? 'Everyone accepted.' : 'Nobody yet.'}</Empty> : (
              <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}><table className="table"><tbody>{people.map((x) => (
                <tr key={x.id}><td>{x.full_name}<span className="small muted"> · {x.department ?? x.employee_code}</span></td>
                  <td className="num small muted">{x.accepted ? fmtDate(x.acknowledged_at.slice(0, 10)) : x.accepted_version ? `accepted v${x.accepted_version}` : ''}</td></tr>
              ))}</tbody></table></div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function PolicyDialog({ policy, onClose, onDone }) {
  const { toast } = useApp();
  const [f, setF] = useState({ title: policy?.title ?? '', body: policy?.body ?? '', askAgain: true });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      if (policy) await patch(`/compliance/policies/${policy.id}`, f); else await post('/compliance/policies', f);
      toast(policy ? (f.askAgain ? 'Policy updated. Everyone was asked to accept it again.' : 'Policy corrected.') : 'Policy published. Everyone was asked to read and accept it.');
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal wide title={policy ? 'Edit policy' : 'New policy'} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="send" disabled={busy || !f.title.trim() || !f.body.trim()} onClick={save}>{policy ? 'Save' : 'Publish'}</Button></>}>
      <div className="stack">
        <Input label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="e.g. Code of conduct" />
        <Input as="textarea" rows={14} label="Policy text" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} maxLength={50000} />
        {policy ? <Switch label="Ask everyone to accept it again (new version)" checked={f.askAgain} onChange={(v) => setF({ ...f, askAgain: v })} />
          : <p className="small muted" style={{ margin: 0 }}>Everyone gets a notification and an email asking them to read and accept it.</p>}
        {policy && !f.askAgain && <p className="small muted" style={{ margin: 0 }}>Only a correction: earlier acceptances stay valid.</p>}
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------- trainings */

function Trainings() {
  const { isHr, isManager, toast } = useApp();
  const confirm = useConfirm();
  const team = isHr || isManager;
  const [showOff, setShowOff] = useState(false);
  const [editing, setEditing] = useState(null);
  const [recording, setRecording] = useState(null);
  const [q, setQ] = useState('');
  const { data, error, loading, reload } = useLoad(() => get(`/compliance/trainings${qs({ includeInactive: showOff ? 'true' : undefined })}`), [showOff]);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  const people = data.people.filter((p) => !q || `${p.full_name} ${p.employee_code} ${p.department ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const removeRecord = async (person, tr, cell) => {
    if (!(await confirm({ title: `Remove ${person.full_name}'s "${tr.title}" completion of ${date(cell.completed_on)}?`, message: 'Use this for a completion recorded by mistake.', confirmLabel: 'Remove', danger: true }))) return;
    try { await del(`/compliance/training-records/${cell.record_id}`); toast('Completion removed.'); reload(); } catch (e) { toast(e.message, 'bad'); }
  };
  const removeTraining = async (tr) => {
    if (!(await confirm({ title: `Delete "${tr.title}"?`, message: 'Only a training with no recorded completions can be deleted.', confirmLabel: 'Delete', danger: true }))) return;
    try { await del(`/compliance/trainings/${tr.id}`); toast('Training deleted.'); reload(); } catch (e) { toast(e.message, 'bad'); }
  };
  return (
    <div className="stack lg">
      {isHr && (
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <Switch label="Show trainings that are switched off" checked={showOff} onChange={setShowOff} />
          <Button kind="primary" icon="plus" onClick={() => setEditing({})}>New training</Button>
        </div>
      )}
      {data.trainings.length === 0 ? <Card><Empty>{isHr ? 'No trainings yet. Add the mandatory ones (fire safety, anti-harassment, data protection…) and how long each stays valid.' : 'No trainings set up yet.'}</Empty></Card> : (
        <>
          {team && (
            <div className="grid cols-3">
              {data.trainings.map((tr) => (
                <Card key={tr.id} title={tr.title} actions={isHr && <>
                  <Button size="sm" icon="check" onClick={() => setRecording(tr)}>Record</Button>
                  <button className="icon-btn" aria-label="Edit training" title="Edit" onClick={() => setEditing(tr)}><Icon name="edit" /></button>
                  <button className="icon-btn" aria-label="Delete training" title="Delete" onClick={() => removeTraining(tr)}><Icon name="trash" /></button></>}>
                  <div className="small muted">{tr.mandatory ? 'Mandatory' : 'Optional'} · {tr.validity_months ? `valid ${tr.validity_months} months` : 'never expires'}{tr.active ? '' : ' · switched off'}</div>
                  <div className="chips" style={{ marginTop: 10 }}>
                    <span className="badge good">{tr.totals.valid} valid</span>
                    {tr.totals.expiring > 0 && <span className="badge warn">{tr.totals.expiring} expiring</span>}
                    {tr.totals.expired > 0 && <span className="badge bad">{tr.totals.expired} expired</span>}
                    {tr.mandatory && tr.totals.missing > 0 && <span className="badge bad">{tr.totals.missing} not done</span>}
                  </div>
                </Card>
              ))}
            </div>
          )}
          <Card className="flush" title={team ? 'Who completed what' : 'My trainings'}
            actions={team && <div style={{ minWidth: 200 }}><Input placeholder="Search people" aria-label="Search people" value={q} onChange={(e) => setQ(e.target.value)} /></div>}>
            {people.length === 0 ? <Empty>No one here.</Empty> : (
              <div className="table-wrap"><table className="table">
                <thead><tr>{team && <th>Person</th>}{data.trainings.map((tr) => <th key={tr.id}>{tr.title}</th>)}</tr></thead>
                <tbody>{people.map((p) => (
                  <tr key={p.id}>
                    {team && <td className="nowrap">{p.full_name}<div className="small muted">{p.department ?? p.employee_code}</div></td>}
                    {data.trainings.map((tr) => {
                      const cell = p.cells[tr.id];
                      return (
                        <td key={tr.id} className="nowrap">
                          <ComplianceBadge status={cell.status} />
                          {cell.completed_on && <div className="small muted">{date(cell.completed_on)}{cell.expires_on ? ` → ${date(cell.expires_on)}` : ''}
                            {isHr && <> <button className="link small" onClick={() => removeRecord(p, tr, cell)}>remove</button></>}</div>}
                        </td>
                      );
                    })}
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Card>
        </>
      )}
      {editing && <TrainingDialog training={editing.id ? editing : null} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {recording && <RecordDialog training={recording} people={data.people} onClose={() => setRecording(null)} onDone={() => { setRecording(null); reload(); }} />}
    </div>
  );
}

function TrainingDialog({ training, onClose, onDone }) {
  const { toast } = useApp();
  const [f, setF] = useState({
    title: training?.title ?? '', description: training?.description ?? '', validityMonths: training?.validity_months ?? '',
    mandatory: training?.mandatory ?? true, active: training?.active ?? true,
  });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setErr(null);
    const body = { ...f, validityMonths: f.validityMonths === '' ? null : Number(f.validityMonths) };
    try {
      if (training) await patch(`/compliance/trainings/${training.id}`, body); else await post('/compliance/trainings', body);
      toast(training ? 'Training updated.' : 'Training added.');
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal title={training ? 'Edit training' : 'New training'} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="check" disabled={busy || !f.title.trim()} onClick={save}>Save</Button></>}>
      <div className="stack">
        <Input label="Name" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} placeholder="e.g. Fire safety" />
        <Input as="textarea" rows={3} label="Description" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={2000} />
        <Input label="Valid for (months)" type="number" min={1} max={120} value={f.validityMonths} onChange={(e) => setF({ ...f, validityMonths: e.target.value })}
          help="Leave empty if it never needs to be done again." />
        <Switch label="Mandatory for everyone" checked={f.mandatory} onChange={(v) => setF({ ...f, mandatory: v })} />
        <Switch label="Active" checked={f.active} onChange={(v) => setF({ ...f, active: v })} />
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}

function RecordDialog({ training, people, onClose, onDone }) {
  const { toast, tz } = useApp();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  const [chosen, setChosen] = useState(new Set());
  const [search, setSearch] = useState('');
  const [completedOn, setCompletedOn] = useState(today);
  const [notes, setNotes] = useState('');
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const shown = people.filter((p) => !search || `${p.full_name} ${p.employee_code} ${p.department ?? ''}`.toLowerCase().includes(search.toLowerCase()));
  const toggle = (id) => setChosen((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allShown = shown.length > 0 && shown.every((p) => chosen.has(p.id));
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await post(`/compliance/trainings/${training.id}/records`, { employeeIds: [...chosen], completedOn, notes });
      toast(`Recorded for ${r.recorded} ${r.recorded === 1 ? 'person' : 'people'}${r.expiresOn ? `, valid until ${fmtDate(r.expiresOn)}` : ''}.`);
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal wide title={`Record "${training.title}"`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="check" disabled={busy || chosen.size === 0} onClick={save}>
        {chosen.size > 1 ? `Record for ${chosen.size} people` : 'Record'}</Button></>}>
      <div className="stack">
        <div className="field">
          <span className="field-label">Who completed it? {chosen.size > 0 && <span className="muted">({chosen.size} chosen)</span>}</span>
          <div className="row">
            <div style={{ flex: 1 }}><Input placeholder="Search people" aria-label="Search people" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
            <Button size="sm" onClick={() => setChosen((cur) => { const n = new Set(cur); shown.forEach((p) => (allShown ? n.delete(p.id) : n.add(p.id))); return n; })}>
              {allShown ? 'Clear' : 'Select all'}</Button>
          </div>
          <div className="people-pick">
            {shown.map((p) => {
              const cell = p.cells[training.id];
              return (
                <label key={p.id} className={`people-pick-row ${chosen.has(p.id) ? 'on' : ''}`}>
                  <input type="checkbox" checked={chosen.has(p.id)} onChange={() => toggle(p.id)} />
                  <span style={{ flex: 1 }}><strong>{p.full_name}</strong> <span className="small muted">{p.department ?? p.employee_code}</span></span>
                  <ComplianceBadge status={cell?.status ?? 'missing'} />
                </label>
              );
            })}
            {shown.length === 0 && <div className="small muted" style={{ padding: 8 }}>No one matches.</div>}
          </div>
        </div>
        <div className="form-grid">
          <Input label="Completed on" type="date" max={today} value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} />
          <Input label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder="e.g. Trainer, certificate number" />
        </div>
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------- deadlines */

const FREQ_LABEL = { once: 'One time', monthly: 'Every month', quarterly: 'Every quarter', yearly: 'Every year' };

function Deadlines() {
  const { toast } = useApp();
  const confirm = useConfirm();
  const [status, setStatus] = useState('open');
  const [editing, setEditing] = useState(null);
  const [completing, setCompleting] = useState(null);
  const { data, error, loading, reload } = useLoad(() => get(`/compliance/obligations${qs({ status })}`), [status]);
  const reopen = async (o) => {
    try { await post(`/compliance/obligations/${o.id}/reopen`); toast('Marked as not done.'); reload(); } catch (e) { toast(e.message, 'bad'); }
  };
  const remove = async (o) => {
    if (!(await confirm({ title: `Delete "${o.title}" due ${date(o.due_date)}?`, message: 'Only this entry is removed; earlier and later repeats stay.', confirmLabel: 'Delete', danger: true }))) return;
    try { await del(`/compliance/obligations/${o.id}`); toast('Deleted.'); reload(); } catch (e) { toast(e.message, 'bad'); }
  };
  const c = data?.counts;
  return (
    <div className="stack lg">
      {c && (
        <div className="grid stats">
          <Stat icon="alert" label="Overdue" value={c.overdue} />
          <Stat icon="clock" label="Due in 14 days" value={c.due_soon} />
          <Stat icon="calendar" label="Open" value={c.open} />
          <Stat icon="check" label="Done" value={c.done} />
        </div>
      )}
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div className="tabs" role="tablist">
          {[['open', 'Open'], ['done', 'Done'], ['all', 'All']].map(([v, l]) => (
            <button key={v} role="tab" className="tab" aria-selected={status === v} onClick={() => setStatus(v)}>{l}</button>
          ))}
        </div>
        <Button kind="primary" icon="plus" onClick={() => setEditing({})}>Add deadline</Button>
      </div>
      <Card className="flush">
        {loading && !data ? <Loading /> : error ? <ErrorBox error={error} /> : data.obligations.length === 0
          ? <Empty>{status === 'open' ? 'No open deadlines. Add EOBI and social security contributions, tax returns, licence renewals… Repeating ones come back automatically.' : 'Nothing here.'}</Empty>
          : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Deadline</th><th>Category</th><th>Repeats</th><th>Due</th><th>Status</th><th /></tr></thead>
              <tbody>{data.obligations.map((o) => (
                <tr key={o.id}>
                  <td><strong>{o.title}</strong>{o.notes && <div className="small muted">{o.notes}</div>}</td>
                  <td>{o.category_label}</td>
                  <td className="nowrap">{FREQ_LABEL[o.frequency]}</td>
                  <td className="nowrap">{date(o.due_date)}</td>
                  <td>{o.status === 'done'
                    ? <><span className="badge good"><Icon name="check" size={12} />Done {date(o.completed_on)}</span>{o.reference && <div className="small muted">Ref: {o.reference}</div>}</>
                    : o.overdue ? <span className="badge bad"><Icon name="alert" size={12} />Overdue · {-o.days_left}d</span>
                      : o.due_soon ? <span className="badge warn"><Icon name="clock" size={12} />{o.days_left === 0 ? 'Due today' : `In ${o.days_left}d`}</span>
                        : <span className="badge"><Icon name="calendar" size={12} />Upcoming</span>}</td>
                  <td className="num nowrap">
                    {o.status === 'pending' ? <Button size="sm" kind="primary" icon="check" onClick={() => setCompleting(o)}>Done</Button>
                      : <Button size="sm" onClick={() => reopen(o)}>Undo</Button>}
                    <button className="icon-btn" aria-label="Edit" title="Edit" onClick={() => setEditing(o)}><Icon name="edit" /></button>
                    <button className="icon-btn" aria-label="Delete" title="Delete" onClick={() => remove(o)}><Icon name="trash" /></button>
                  </td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
      </Card>
      {editing && <ObligationDialog item={editing.id ? editing : null} categories={data?.categories ?? {}} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {completing && <CompleteDialog item={completing} onClose={() => setCompleting(null)} onDone={() => { setCompleting(null); reload(); }} />}
    </div>
  );
}

function ObligationDialog({ item, categories, onClose, onDone }) {
  const { toast } = useApp();
  const [f, setF] = useState({ title: item?.title ?? '', category: item?.category ?? 'eobi', frequency: item?.frequency ?? 'monthly', dueDate: item?.due_date ?? '', notes: item?.notes ?? '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      if (item) await patch(`/compliance/obligations/${item.id}`, f); else await post('/compliance/obligations', f);
      toast(item ? 'Deadline updated.' : 'Deadline added.');
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal title={item ? 'Edit deadline' : 'Add deadline'} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="check" disabled={busy || !f.title.trim() || !f.dueDate} onClick={save}>Save</Button></>}>
      <div className="stack">
        <Input label="What" value={f.title} onChange={set('title')} maxLength={200} placeholder="e.g. EOBI monthly contribution" />
        <div className="form-grid">
          <Input as="select" label="Category" value={f.category} onChange={set('category')}>
            {Object.entries(categories).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Input>
          <Input as="select" label="Repeats" value={f.frequency} onChange={set('frequency')}>
            {Object.entries(FREQ_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Input>
          <Input label={item ? 'Due date' : 'Next due date'} type="date" value={f.dueDate} onChange={set('dueDate')} />
        </div>
        <Input as="textarea" rows={2} label="Notes" value={f.notes} onChange={set('notes')} maxLength={2000} placeholder="Where to file, who to contact, amounts…" />
        <p className="small muted" style={{ margin: 0 }}>HR is reminded 7 days before, the day before, on the day and the day after if it is still open.</p>
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}

function CompleteDialog({ item, onClose, onDone }) {
  const { toast, tz } = useApp();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  const [f, setF] = useState({ completedOn: today, reference: '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await post(`/compliance/obligations/${item.id}/complete`, f);
      toast(r.next ? `Done. The next one is due ${fmtDate(r.next.due_date)}.` : 'Marked as done.');
      onDone();
    } catch (e) { setErr(e); setBusy(false); }
  };
  return (
    <Modal title={`Done: ${item.title}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" icon="check" disabled={busy} onClick={save}>Mark as done</Button></>}>
      <div className="stack">
        <div className="form-grid">
          <Input label="Done on" type="date" max={today} value={f.completedOn} onChange={(e) => setF({ ...f, completedOn: e.target.value })} />
          <Input label="Reference" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={200} placeholder="Challan / receipt / filing no." />
        </div>
        {item.frequency !== 'once' && <p className="small muted" style={{ margin: 0 }}>The next one ({FREQ_LABEL[item.frequency].toLowerCase()}) is added automatically.</p>}
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}
