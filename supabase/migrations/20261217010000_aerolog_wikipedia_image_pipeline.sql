-- AEROLOG: Wikimedia aircraft photos + original technical diagrams image pipeline
begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'aerolog-images',
  'aerolog-images',
  true,
  8388608,
  array['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']::text[]
)
on conflict (id) do update
set public = true,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

alter table public.posts
  add column if not exists image_import_status text,
  add column if not exists image_import_error text,
  add column if not exists image_source_file_title text,
  add column if not exists image_storage_path text;

grant select, update on table public.posts to service_role;

do $$
begin
  if not exists (
    select 1 from vault.decrypted_secrets where name = 'aerolog_ingest_token'
  ) then
    perform vault.create_secret(
      gen_random_uuid()::text || gen_random_uuid()::text,
      'aerolog_ingest_token',
      'Internal AEROLOG image ingest webhook token',
      null
    );
  end if;
end;
$$;

create or replace function public.validate_aerolog_ingest_token(p_token text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from vault.decrypted_secrets
    where name = 'aerolog_ingest_token'
      and decrypted_secret = p_token
  );
$$;

revoke all on function public.validate_aerolog_ingest_token(text) from public, anon, authenticated;
grant execute on function public.validate_aerolog_ingest_token(text) to service_role;

create schema if not exists private;

create or replace function private.enqueue_aerolog_image_import()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token text;
begin
  if new.category not in ('Aircraft Archive','Aircraft Design','Aerodynamics','Propulsion','Flight Control')\n     or nullif(new.image_url, '') is not null then
    return new;
  end if;

  select decrypted_secret into v_token
  from vault.decrypted_secrets
  where name = 'aerolog_ingest_token'
  limit 1;

  if v_token is null then
    update public.posts
      set image_import_status = 'failed',
          image_import_error = 'Internal image-ingest token is missing.'
      where id = new.id;
    return new;
  end if;

  update public.posts
    set image_import_status = 'queued',
        image_import_error = null
    where id = new.id;

  perform net.http_post(
    url := 'https://urwdnynygxzvhqgcnlua.supabase.co/functions/v1/aerolog-image-ingest',
    body := jsonb_build_object('post_id', new.id),
    params := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVyd2RueW55Z3h6dmhxZ2NubHVhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc0MTI4MTksImV4cCI6MjExMjk4ODgxOX0.3RmYZ_jrWPZG5y9g56PkBu_TxUAKaeFjoZgiVxGsChc',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVyd2RueW55Z3h6dmhxZ2NubHVhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc0MTI4MTksImV4cCI6MjExMjk4ODgxOX0.3RmYZ_jrWPZG5y9g56PkBu_TxUAKaeFjoZgiVxGsChc',
      'x-aerolog-ingest-token', v_token
    ),
    timeout_milliseconds := 20000
  );

  return new;
end;
$$;

revoke all on function private.enqueue_aerolog_image_import() from public, anon, authenticated;

drop trigger if exists aerolog_image_ingest_after_insert on public.posts;
create trigger aerolog_image_ingest_after_insert
after insert on public.posts
for each row
when (new.category in ('Aircraft Archive','Aircraft Design','Aerodynamics','Propulsion','Flight Control') and (new.image_url is null or new.image_url = ''))
execute function private.enqueue_aerolog_image_import();

drop trigger if exists aerolog_image_ingest_after_update on public.posts;
create trigger aerolog_image_ingest_after_update
after update of title, category, image_url on public.posts
for each row
when (new.category in ('Aircraft Archive','Aircraft Design','Aerodynamics','Propulsion','Flight Control') and (new.image_url is null or new.image_url = ''))
execute function private.enqueue_aerolog_image_import();

commit;
