-- Ezuth multiplayer: scripts written together.
-- Paste into Supabase → SQL Editor → New query → Run (after schema.sql and limits.sql).
-- Safe to run again.
--
--   script_docs     a shared script: its merged content (Yjs snapshot, base64)
--   script_updates  edits since that snapshot, appended by editors
--   script_members  who may open it (by Google email) and as viewer or editor; at most 10
--   script_invites  invite links (a random token → a role)
--
-- Row-level security: only the owner and members can read a script; only the
-- owner and editors can change it; only the owner manages people and links.
-- Realtime (live typing, cursors) uses private channels named script:<id>,
-- with the same rules (see the policies on realtime.messages at the end).

create table if not exists public.script_docs (
  id            text        primary key check (char_length(id) between 8 and 64),
  owner_id      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  owner_name    text        not null default '' check (char_length(owner_name) <= 200),
  owner_avatar  text        check (char_length(owner_avatar) <= 1000),
  title         text        not null default '' check (char_length(title) <= 500),
  snapshot      text        not null default '' check (char_length(snapshot) < 8000000),
  snapshot_upto bigint      not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table if not exists public.script_members (
  script_id text        not null references public.script_docs (id) on delete cascade,
  email     text        not null check (email = lower(email) and char_length(email) between 3 and 320),
  user_id   uuid        references auth.users (id) on delete set null,
  name      text        check (char_length(name) <= 200),
  avatar    text        check (char_length(avatar) <= 1000),
  role      text        not null check (role in ('viewer', 'editor')),
  added_at  timestamptz not null default now(),
  primary key (script_id, email)
);

create table if not exists public.script_invites (
  token      text        primary key check (char_length(token) between 20 and 64),
  script_id  text        not null references public.script_docs (id) on delete cascade,
  role       text        not null check (role in ('viewer', 'editor')),
  revoked    boolean     not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.script_updates (
  id         bigserial   primary key,
  script_id  text        not null references public.script_docs (id) on delete cascade,
  data       text        not null check (char_length(data) between 1 and 2000000),
  author     uuid        not null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists script_updates_by_script on public.script_updates (script_id, id);
create index if not exists script_members_by_user on public.script_members (user_id);
create index if not exists script_members_by_email on public.script_members (email);

-- ---------- who am I to this script? ('owner' | 'editor' | 'viewer' | null) ----------
create or replace function public.script_role(sid text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (select 1 from public.script_docs d where d.id = sid and d.owner_id = auth.uid()) then 'owner'
    else (
      select m.role from public.script_members m
      where m.script_id = sid
        and (m.user_id = auth.uid() or m.email = lower(coalesce(auth.jwt() ->> 'email', '')))
      order by (m.role = 'editor') desc
      limit 1
    )
  end
$$;
revoke all on function public.script_role(text) from public, anon;
grant execute on function public.script_role(text) to authenticated;

-- ---------- at most 10 people per script ----------
create or replace function public.script_members_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.script_members where script_id = new.script_id and email = new.email)
     and (select count(*) from public.script_members where script_id = new.script_id) >= 10 then
    raise exception 'A script can have at most 10 collaborators.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
drop trigger if exists script_members_limit on public.script_members;
create trigger script_members_limit before insert on public.script_members
  for each row execute function public.script_members_limit();

-- ---------- row-level security ----------
alter table public.script_docs    enable row level security;
alter table public.script_members enable row level security;
alter table public.script_invites enable row level security;
alter table public.script_updates enable row level security;

revoke all on public.script_docs, public.script_members, public.script_invites, public.script_updates from anon;
grant select, insert, update, delete on public.script_docs, public.script_members, public.script_invites to authenticated;
grant select, insert on public.script_updates to authenticated;
grant usage on sequence public.script_updates_id_seq to authenticated;

drop policy if exists "docs read"   on public.script_docs;
drop policy if exists "docs add"    on public.script_docs;
drop policy if exists "docs change" on public.script_docs;
drop policy if exists "docs delete" on public.script_docs;
create policy "docs read"   on public.script_docs for select using (owner_id = auth.uid() or public.script_role(id) is not null);
create policy "docs add"    on public.script_docs for insert with check (owner_id = auth.uid());
create policy "docs change" on public.script_docs for update
  using (public.script_role(id) in ('owner', 'editor'))
  with check (public.script_role(id) in ('owner', 'editor'));
create policy "docs delete" on public.script_docs for delete using (owner_id = auth.uid());

-- editors may not change the owner or the snapshot directly (compact_script does that)
create or replace function public.script_docs_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.owner_id <> old.owner_id or new.created_at <> old.created_at then
    raise exception 'Not allowed.' using errcode = 'insufficient_privilege';
  end if;
  if (new.snapshot <> old.snapshot or new.snapshot_upto <> old.snapshot_upto)
     and current_setting('ezuth.compacting', true) is distinct from 'on' then
    raise exception 'Not allowed.' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;
drop trigger if exists script_docs_guard on public.script_docs;
create trigger script_docs_guard before update on public.script_docs
  for each row execute function public.script_docs_guard();

drop policy if exists "members read"   on public.script_members;
drop policy if exists "members add"    on public.script_members;
drop policy if exists "members change" on public.script_members;
drop policy if exists "members delete" on public.script_members;
create policy "members read"   on public.script_members for select using (public.script_role(script_id) is not null);
create policy "members add"    on public.script_members for insert with check (public.script_role(script_id) = 'owner');
create policy "members change" on public.script_members for update
  using (public.script_role(script_id) = 'owner') with check (public.script_role(script_id) = 'owner');
-- the owner removes anyone; a member can leave
create policy "members delete" on public.script_members for delete using (
  public.script_role(script_id) = 'owner'
  or user_id = auth.uid()
  or email = lower(coalesce(auth.jwt() ->> 'email', ''))
);

drop policy if exists "invites owner" on public.script_invites;
create policy "invites owner" on public.script_invites for all
  using (public.script_role(script_id) = 'owner') with check (public.script_role(script_id) = 'owner');

drop policy if exists "updates read" on public.script_updates;
drop policy if exists "updates add"  on public.script_updates;
create policy "updates read" on public.script_updates for select using (public.script_role(script_id) is not null);
create policy "updates add"  on public.script_updates for insert
  with check (author = auth.uid() and public.script_role(script_id) in ('owner', 'editor'));

-- ---------- opening an invite link ----------
create or replace function public.accept_invite(tok text, my_name text, my_avatar text)
returns table (script_id text, role text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  inv public.script_invites;
  me  text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if auth.uid() is null or me = '' then
    raise exception 'Sign in first.' using errcode = 'insufficient_privilege';
  end if;
  select * into inv from public.script_invites i where i.token = tok and not i.revoked;
  if not found then
    raise exception 'This invite link has expired or was turned off.' using errcode = 'no_data_found';
  end if;
  if public.script_role(inv.script_id) is null then
    insert into public.script_members (script_id, email, user_id, name, avatar, role)
    values (inv.script_id, me, auth.uid(), left(my_name, 200), left(my_avatar, 1000), inv.role);
  else
    -- already in: an edit link upgrades a viewer
    update public.script_members m
       set user_id = auth.uid(), name = left(my_name, 200), avatar = left(my_avatar, 1000),
           role = case when inv.role = 'editor' then 'editor' else m.role end
     where m.script_id = inv.script_id and (m.user_id = auth.uid() or m.email = me);
  end if;
  return query select inv.script_id, public.script_role(inv.script_id);
end;
$$;
revoke all on function public.accept_invite(text, text, text) from public, anon;
grant execute on function public.accept_invite(text, text, text) to authenticated;

-- ---------- on opening a shared script: show my name and photo to the others ----------
create or replace function public.claim_membership(sid text, my_name text, my_avatar text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.script_members m
     set user_id = auth.uid(), name = left(my_name, 200), avatar = left(my_avatar, 1000)
   where m.script_id = sid
     and (m.user_id = auth.uid() or m.email = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;
revoke all on function public.claim_membership(text, text, text) from public, anon;
grant execute on function public.claim_membership(text, text, text) to authenticated;

-- ---------- folding many small edits into the snapshot ----------
create or replace function public.compact_script(sid text, snap text, upto bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.script_role(sid) not in ('owner', 'editor') then
    raise exception 'Not allowed.' using errcode = 'insufficient_privilege';
  end if;
  perform set_config('ezuth.compacting', 'on', true);
  update public.script_docs d set snapshot = snap, snapshot_upto = upto, updated_at = now()
   where d.id = sid and upto > d.snapshot_upto;
  if found then
    delete from public.script_updates u where u.script_id = sid and u.id <= upto;
  end if;
  perform set_config('ezuth.compacting', 'off', true);
end;
$$;
revoke all on function public.compact_script(text, text, bigint) from public, anon;
grant execute on function public.compact_script(text, text, bigint) to authenticated;

-- ---------- Realtime: private channels "script:<id>" ----------
-- Members may listen (and show where they are); only editors may send edits.
drop policy if exists "ezuth script channel read"  on realtime.messages;
drop policy if exists "ezuth script channel write" on realtime.messages;
create policy "ezuth script channel read" on realtime.messages for select to authenticated using (
  realtime.topic() like 'script:%'
  and public.script_role(substr(realtime.topic(), 8)) is not null
);
create policy "ezuth script channel write" on realtime.messages for insert to authenticated with check (
  realtime.topic() like 'script:%'
  and (
    (realtime.messages.extension = 'presence' and public.script_role(substr(realtime.topic(), 8)) is not null)
    or (realtime.messages.extension = 'broadcast' and public.script_role(substr(realtime.topic(), 8)) in ('owner', 'editor'))
  )
);
