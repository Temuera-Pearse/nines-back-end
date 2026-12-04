create table if not exists race_authority_fence (
  singleton boolean primary key default true check (singleton),
  fencing_token bigint not null default 0 check (fencing_token >= 0),
  updated_at timestamptz not null default now()
);

insert into race_authority_fence (singleton, fencing_token)
values (true, 0)
on conflict (singleton) do nothing;

alter table races
  add column if not exists authority_fencing_token bigint not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'races_authority_fencing_token_chk'
  ) then
    alter table races add constraint races_authority_fencing_token_chk
      check (authority_fencing_token >= 0);
  end if;
end
$$;
