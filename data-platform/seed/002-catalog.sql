create schema if not exists catalog;

create table if not exists catalog.files (
  id text primary key, workspace_id text not null, name text not null,
  mime_type text, size_bytes bigint, source_url text, current_version int not null default 1,
  created_at timestamptz not null default now()
);
create table if not exists catalog.file_versions (
  file_id text not null references catalog.files(id), version int not null,
  sha256 text, storage_key text, status text not null default 'ready', created_at timestamptz not null default now(),
  primary key(file_id, version)
);
alter table catalog.file_versions add column if not exists storage_key text;
create table if not exists catalog.datasets (
  id text primary key, workspace_id text not null, name text not null, description text,
  current_version int not null default 1, created_at timestamptz not null default now()
);
create table if not exists catalog.dataset_versions (
  dataset_id text not null references catalog.datasets(id), version int not null,
  row_count bigint not null, columns jsonb not null, physical_schema text not null,
  physical_table text not null, status text not null default 'ready',
  created_at timestamptz not null default now(), primary key(dataset_id, version)
);
create table if not exists catalog.processing_runs (
  id text primary key, workspace_id text not null, kind text not null,
  status text not null, result_dataset_id text, created_at timestamptz not null default now()
);
alter table catalog.processing_runs add column if not exists result_dataset_id text;
create table if not exists catalog.dataset_lineage (
  result_dataset_id text not null references catalog.datasets(id), result_version int not null,
  source_dataset_id text not null references catalog.datasets(id), source_version int not null,
  processing_run_id text not null references catalog.processing_runs(id),
  primary key(result_dataset_id, result_version, source_dataset_id, source_version, processing_run_id)
);
create table if not exists catalog.dataset_file_sources (
  dataset_id text not null references catalog.datasets(id), version int not null,
  file_id text not null references catalog.files(id), file_version int not null default 1,
  primary key(dataset_id, version, file_id, file_version)
);

insert into catalog.files(id, workspace_id, name, mime_type, size_bytes, source_url)
values ('file_chinook_sql','default','Chinook_PostgreSql.sql','application/sql',600200,
        'https://github.com/lerocha/chinook-database') on conflict(id) do nothing;
insert into catalog.file_versions(file_id, version, sha256)
values ('file_chinook_sql',1,'source-repository-seed') on conflict(file_id,version) do nothing;

do $$
declare t record; cols jsonb; n bigint; ds text; physical_name text;
begin
  for t in select it.table_name as name from information_schema.tables it where it.table_schema='public' and it.table_type='BASE TABLE' loop
    physical_name := t.name; ds := 'ds_chinook_' || physical_name;
    select jsonb_agg(jsonb_build_object('name', column_name, 'type', data_type, 'nullable', is_nullable='YES') order by ordinal_position)
      into cols from information_schema.columns where table_schema='public' and information_schema.columns.table_name=physical_name;
    execute format('select count(*) from public.%I', physical_name) into n;
    insert into catalog.datasets(id,workspace_id,name,description) values(ds,'default','Chinook · '||physical_name,'Chinook sample table') on conflict(id) do nothing;
    insert into catalog.dataset_versions(dataset_id,version,row_count,columns,physical_schema,physical_table)
      values(ds,1,n,coalesce(cols,'[]'::jsonb),'public',physical_name) on conflict(dataset_id,version) do nothing;
  end loop;
end $$;
