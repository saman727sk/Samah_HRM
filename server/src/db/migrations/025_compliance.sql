-- =====================================================================
-- Compliance module (services/compliance.js):
--
--   compliance_documents     employees' papers with an expiry date (CNIC, passport, visa, contract...)
--   compliance_policies      company policies everyone must read and accept; editing one with
--                            "ask again" bumps the version, so everyone accepts the new text
--   policy_acknowledgements  who accepted which version, and when
--   compliance_obligations   statutory / legal deadlines (EOBI, social security, tax returns...);
--                            completing a recurring one creates the next due date
--   compliance_trainings     mandatory trainings, with how long a completion stays valid
--   training_records         who completed which training, and until when it is valid
--   compliance_reminders     which company-days already got the morning reminders (sent once a day)
--
-- HR manages everything; a manager sees their team; an employee sees their own and accepts policies.
-- =====================================================================

create table compliance_documents (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  employee_id uuid not null,
  doc_type    text not null check (doc_type in ('cnic', 'passport', 'visa', 'work_permit', 'driving_license', 'contract', 'medical', 'other')),
  title       text check (title is null or length(title) <= 120),            -- name for 'other', or a detail ("Dubai residence visa")
  doc_number  text check (doc_number is null or length(doc_number) <= 100),
  issued_on   date,
  expires_on  date,                                                          -- null = does not expire
  notes       text check (notes is null or length(notes) <= 1000),
  created_by  uuid references users(id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (expires_on is null or issued_on is null or expires_on >= issued_on),
  unique (tenant_id, id),
  foreign key (tenant_id, employee_id) references employees (tenant_id, id)
);
create index compliance_documents_employee on compliance_documents (tenant_id, employee_id);
create index compliance_documents_expiry on compliance_documents (tenant_id, expires_on) where expires_on is not null;

create table compliance_policies (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  title        text not null check (length(title) between 1 and 200),
  body         text not null check (length(body) between 1 and 50000),
  version      int not null default 1 check (version >= 1),
  status       text not null default 'active' check (status in ('active', 'archived')),
  published_at timestamptz not null default now(),                          -- when this version went out
  created_by   uuid references users(id),
  updated_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (tenant_id, id)
);
create index compliance_policies_status on compliance_policies (tenant_id, status);

create table policy_acknowledgements (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  policy_id       uuid not null,
  version         int not null,
  employee_id     uuid not null,
  acknowledged_at timestamptz not null default now(),
  unique (policy_id, employee_id, version),
  foreign key (tenant_id, policy_id) references compliance_policies (tenant_id, id) on delete cascade,
  foreign key (tenant_id, employee_id) references employees (tenant_id, id)
);
create index policy_acknowledgements_employee on policy_acknowledgements (tenant_id, employee_id);

create table compliance_obligations (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  series_id    uuid not null,                                               -- the same for every repeat of one obligation
  title        text not null check (length(title) between 1 and 200),
  category     text not null default 'other' check (category in ('eobi', 'social_security', 'income_tax', 'sales_tax', 'labour', 'license', 'other')),
  frequency    text not null default 'once' check (frequency in ('once', 'monthly', 'quarterly', 'yearly')),
  due_date     date not null,
  status       text not null default 'pending' check (status in ('pending', 'done')),
  completed_on date,
  completed_by uuid references users(id),
  reference    text check (reference is null or length(reference) <= 200),  -- challan / receipt / filing number
  notes        text check (notes is null or length(notes) <= 2000),
  created_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((status = 'done') = (completed_on is not null))
);
create index compliance_obligations_due on compliance_obligations (tenant_id, status, due_date);
create unique index compliance_obligations_series_due on compliance_obligations (tenant_id, series_id, due_date);

create table compliance_trainings (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  title           text not null check (length(title) between 1 and 200),
  description     text check (description is null or length(description) <= 2000),
  validity_months int check (validity_months is null or validity_months between 1 and 120), -- null = never needs renewing
  mandatory       boolean not null default true,                             -- everyone must have it
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (tenant_id, id)
);

create table training_records (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  training_id  uuid not null,
  employee_id  uuid not null,
  completed_on date not null,
  expires_on   date,                                                         -- from the training's validity; null = no expiry
  notes        text check (notes is null or length(notes) <= 1000),
  recorded_by  uuid references users(id),
  created_at   timestamptz not null default now(),
  foreign key (tenant_id, training_id) references compliance_trainings (tenant_id, id) on delete cascade,
  foreign key (tenant_id, employee_id) references employees (tenant_id, id)
);
create index training_records_employee on training_records (tenant_id, employee_id, training_id, completed_on desc);

-- Keyed by "id" like every table (the Firebase mirror needs it); still one run per company-day.
create table compliance_reminders (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  day        date not null,
  sent       int not null default 0,
  created_at timestamptz not null default now(),
  unique (tenant_id, day)
);

-- The new module: on for every company, and part of every plan.
insert into feature_flags (tenant_id, module_key, enabled)
  select id, 'compliance', true from tenants
  on conflict (tenant_id, module_key) do nothing;
update plans set modules = modules || '["compliance"]'::jsonb, updated_at = now()
  where modules is not null and not modules @> '["compliance"]'::jsonb;
update subscriptions set modules = modules || '["compliance"]'::jsonb
  where modules is not null and not modules @> '["compliance"]'::jsonb;

insert into translations (tenant_id, locale, key, value) values
  (null, 'en', 'notify.policy_published.title', 'Please read and accept: {title}'),
  (null, 'en', 'notify.policy_published.body', '{by} published the policy "{title}". Open Compliance to read it and accept it.'),
  (null, 'en', 'notify.policy_updated.title', 'Policy updated: {title}'),
  (null, 'en', 'notify.policy_updated.body', '{by} changed the policy "{title}" (version {version}). Please read it again and accept it.'),
  (null, 'en', 'notify.document_expiring.title', 'Your {document} {when}'),
  (null, 'en', 'notify.document_expiring.body', 'Your {document} {when} ({date}). Please renew it and give the new copy to HR.'),
  (null, 'en', 'notify.training_expiring.title', 'Training "{training}" {when}'),
  (null, 'en', 'notify.training_expiring.body', 'Your "{training}" training {when} ({date}). Please ask HR when you can do it again.'),
  (null, 'en', 'notify.compliance_digest.title', 'Compliance: {count} items need attention'),
  (null, 'en', 'notify.compliance_digest.body', '{list}')
on conflict (tenant_id, locale, key) do nothing;
