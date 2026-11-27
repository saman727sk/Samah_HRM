-- =====================================================================
-- Scans / PDFs attached to compliance documents (services/compliance.js).
-- Stored like work-log files (migration 018): base64 in 512 KB chunks, so they live in the
-- database (and its Firebase mirror) with everything else. Deleting a document deletes its files.
-- =====================================================================

create table compliance_document_files (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  document_id  uuid not null,
  file_name    text not null check (length(file_name) between 1 and 200),
  mime         text not null,
  size_bytes   int not null check (size_bytes > 0 and size_bytes <= 10485760),
  chunk_count  int not null check (chunk_count > 0),
  uploaded_by  uuid references users(id),
  created_at   timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, document_id) references compliance_documents (tenant_id, id) on delete cascade
);
create index compliance_document_files_doc on compliance_document_files (tenant_id, document_id);

create table compliance_document_file_chunks (
  id        uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id),
  file_id   uuid not null,
  seq       int not null check (seq >= 0),
  data      text not null,
  unique (file_id, seq),
  foreign key (tenant_id, file_id) references compliance_document_files (tenant_id, id) on delete cascade
);
