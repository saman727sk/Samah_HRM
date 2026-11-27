alter table compliance_documents
  add column review_status text check (review_status in ('requested', 'submitted', 'verified', 'changes_requested')),
  add column review_note text,
  add column reviewed_at timestamptz,
  add column reviewed_by uuid references users(id) on delete set null;

insert into translations (tenant_id, locale, key, value) values
  (null, 'en', 'notify.document_requested.title', 'HR requested a document'),
  (null, 'en', 'notify.document_requested.body', 'Upload the requested document in Compliance → Documents.'),
  (null, 'en', 'notify.document_submitted.title', 'A document is ready for review'),
  (null, 'en', 'notify.document_submitted.body', 'Open Compliance → Documents to review the submission.'),
  (null, 'en', 'notify.document_reviewed.title', 'HR reviewed your document'),
  (null, 'en', 'notify.document_reviewed.body', 'Open Compliance → Documents to see the result.')
on conflict (tenant_id, locale, key) do nothing;
