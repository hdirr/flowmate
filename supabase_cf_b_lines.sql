-- ============================================================================
-- FlowMate — CF-B · B1 + B2: a LINHA (número) como entidade + troca de número (2026-12-30)
-- Desenho e decisões: docs/roadmap-api/DESENHO-LINHAS-E-RETENCAO.md
--
-- Ideia: cada número da empresa é uma linha (whatsapp_lines). Conversa, mensagem e grupo guardam
-- line_id. ARQUIVAR = encerrar a linha (1 registro), sem tocar em nenhuma conversa ou mensagem.
--
-- NADA É APAGADO por este arquivo. Contatos, leads, notas e etiquetas de contato não são tocados.
--
-- ORDEM (o SQL Editor mostra só o resultado da ÚLTIMA consulta: rode uma por vez):
--   PARTE 0  conferência ANTES (SÓ LEITURA)            → me mande os resultados
--   PARTE 1  estrutura (aditiva; o código de hoje continua igual). A partir daqui, NÃO trocar de
--            número até a PARTE 2 terminar
--   PARTE 2  ajuste único da troca de 30/12  ⛔ SÓ DEPOIS que eu avisar que o código novo está no ar
--            Logo antes dela, rode a PARTE 1 DE NOVO (preenche quem entrou no intervalo) e confira a
--            1.9: os "sem_linha" precisam estar em 0
--   PARTE 3  conferência DEPOIS (SÓ LEITURA)
--   ROLLBACK no fim, comentado
-- Por que a PARTE 2 espera: ela permite duas conversas com o mesmo cliente (uma por número). O
-- código de hoje procura por (empresa, telefone) e, achando duas, para de responder.
-- ============================================================================


-- ============================================================================
-- PARTE 0 — conferência ANTES (só leitura). Sem nome, telefone inteiro nem conteúdo.
-- ============================================================================

-- 0.1 Trocas registradas (só o final dos números). Esperado: a de 30/12 com status connected.
select left(company_id::text, 8) as empresa, right(old_phone, 4) as antigo, right(new_phone, 4) as novo,
       status, disconnected_at, connected_at
  from public.whatsapp_number_changes order by requested_at;

-- 0.2 Contatos por empresa: quantos têm marca de "salvo no CRM" e a origem dos que não têm
select left(c.company_id::text, 8) as empresa, count(*) as contatos,
       count(*) filter (where m.lead)     as com_lead,
       count(*) filter (where m.nota)     as com_nota,
       count(*) filter (where m.etiqueta) as com_etiqueta,
       count(*) filter (where m.usuario)  as criado_por_usuario,
       count(*) filter (where m.lead or m.nota or m.etiqueta or m.usuario or m.api) as salvos_no_crm,
       count(*) filter (where not (m.lead or m.nota or m.etiqueta or m.usuario or m.api)) as sem_nenhuma_marca
  from public.crm_contacts c
  cross join lateral (select
    exists (select 1 from public.crm_leads l where l.contact_id = c.id) as lead,
    exists (select 1 from public.crm_notes n where n.contact_id = c.id) as nota,   -- "sem_nenhuma_marca" = criado pela /v1 ou formulário só com nome/telefone
    cardinality(c.tags) > 0                                             as etiqueta,
    c.created_by is not null                                            as usuario,
    (c.external_id is not null or c.email is not null or c.fields <> '{}'::jsonb) as api) m
 group by 1 order by 1;

-- 0.3 O que a PARTE 2 arquivaria (corte = quando o número antigo saiu)
with t as (
  select distinct on (company_id) company_id, extract(epoch from coalesce(disconnected_at, connected_at))::bigint as corte
    from public.whatsapp_number_changes where status = 'connected' order by company_id, requested_at desc)
select left(t.company_id::text, 8) as empresa,
       (select count(*) from public.whatsapp_messages m where m.company_id = t.company_id and m.timestamp <  t.corte) as mensagens_do_antigo,
       (select count(*) from public.whatsapp_messages m where m.company_id = t.company_id and m.timestamp >= t.corte) as mensagens_do_novo,
       (select count(*) from public.conversations c where c.company_id = t.company_id) as conversas_hoje,
       (select count(*) from public.conversations c where c.company_id = t.company_id and exists
          (select 1 from public.whatsapp_messages m where m.company_id = c.company_id and m.remote_jid = c.remote_jid and m.timestamp >= t.corte)) as conversas_com_mensagem_do_novo,
       (select count(*) from public.whatsapp_groups g where g.company_id = t.company_id) as grupos_hoje
  from t;

-- 0.4 Tamanho das tabelas (dados e índices)
select relname as tabela, n_live_tup as linhas, pg_size_pretty(pg_table_size(relid)) as dados,
       pg_size_pretty(pg_indexes_size(relid)) as indices,
       case when n_live_tup > 0 then pg_total_relation_size(relid) / n_live_tup end as bytes_por_linha
  from pg_stat_user_tables where schemaname = 'public' order by pg_total_relation_size(relid) desc limit 15;

-- 0.5 Banco inteiro e mensagens por dia (últimos 9 dias, todas as empresas)
select pg_size_pretty(pg_database_size(current_database())) as banco,
       count(*) as mensagens, count(distinct company_id) as empresas,
       round(count(*) filter (where timestamp > extract(epoch from now() - interval '9 days')) / 9.0) as mensagens_por_dia
  from public.whatsapp_messages;

-- 0.6 Chaves únicas e políticas atuais (a PARTE 2 troca a única de conversations e a de grupos)
select 'indice' as tipo, tablename as tabela, indexname as nome, indexdef as definicao from pg_indexes
 where schemaname = 'public' and tablename in ('conversations','whatsapp_groups') and indexdef ilike '%unique%'
union all
select 'politica', tablename, policyname, cmd || ' ' || coalesce(qual, '') from pg_policies
 where schemaname = 'public' and tablename in ('conversations','whatsapp_groups','whatsapp_messages') order by 1, 2, 3;

-- 0.6b Conversas que têm mensagem mas não têm registro (vieram da importação). A PARTE 2 cria.
select count(*) as sem_registro from (
  select m.company_id, m.remote_jid from public.whatsapp_messages m
   where m.company_id is not null and m.remote_jid not like '%@broadcast' and m.remote_jid not like '%@newsletter'
     and not exists (select 1 from public.conversations c where c.company_id = m.company_id and c.remote_jid = m.remote_jid)
   group by 1, 2) x;

-- 0.7 EXPLAIN de hoje — lista do Chats (a tela baixa todas as mensagens de 7 dias)
explain (analyze, buffers) select * from public.whatsapp_messages
 where instance_name = (select instance_name from public.whatsapp_messages order by timestamp desc nulls last limit 1)
   and timestamp >= extract(epoch from now() - interval '7 days')::bigint
 order by timestamp desc, id desc limit 1000;

-- 0.8 EXPLAIN de hoje — GET /v1/conversations
explain (analyze, buffers) select id, remote_jid, contact_id, state, state_since, state_by, updated_at from public.conversations
 where company_id = (select company_id from public.whatsapp_messages where company_id is not null order by timestamp desc nulls last limit 1)
 order by updated_at desc nulls last, id desc limit 20;

-- 0.9 whatsapp_instances está vazia em produção (30/12), embora o código grave nela. O banco recusa
--     (nunca entrou nada) ou a linha foi apagada? Colunas, regras, índices, gatilhos, permissões e
--     contadores. Sem nenhum dado; do gatilho, só o nome e a função (os argumentos podem ter segredo).
select 'coluna' as tipo, column_name::text as nome, data_type || case when is_nullable = 'NO' then ' NOT NULL' else '' end || coalesce(' default ' || column_default, '') as detalhe
  from information_schema.columns where table_schema = 'public' and table_name = 'whatsapp_instances'
union all select 'regra', conname::text, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.whatsapp_instances'::regclass
union all select 'indice', indexname::text, indexdef from pg_indexes where schemaname = 'public' and tablename = 'whatsapp_instances'
union all select 'gatilho', tgname::text, tgfoid::regproc::text || ' (' || tgenabled::text || ')' from pg_trigger where tgrelid = 'public.whatsapp_instances'::regclass and not tgisinternal
union all select 'permissao', 'service_role ' || p, has_table_privilege('service_role', 'public.whatsapp_instances', p)::text from unnest(array['SELECT','INSERT','UPDATE']) p
union all select 'linhas', 'total', count(*)::text from public.whatsapp_instances
union all select 'linhas', 'inseridas / alteradas / apagadas', n_tup_ins || ' / ' || n_tup_upd || ' / ' || n_tup_del from pg_stat_user_tables where relid = 'public.whatsapp_instances'::regclass
 order by 1, 2;

-- 0.10 Por que ~5 KB por mensagem: sobra de linhas apagadas, índices e colunas mais pesadas
with m as (select * from public.whatsapp_messages)
select 'tabela' as tipo, 'vivas / mortas / último autovacuum' as nome, n_live_tup || ' / ' || n_dead_tup || ' / ' || coalesce(last_autovacuum::text, 'nunca') as valor
  from pg_stat_user_tables where relid = 'public.whatsapp_messages'::regclass
union all select 'tabela', 'principal / tudo sem índices', pg_size_pretty(pg_relation_size('public.whatsapp_messages')) || ' / ' || pg_size_pretty(pg_table_size('public.whatsapp_messages'))
union all select 'tabela', 'bytes médios de uma linha viva', round(avg(pg_column_size(m.*)))::text from m
union all select 'indice', indexrelid::regclass::text, pg_size_pretty(pg_relation_size(indexrelid)) from pg_index where indrelid = 'public.whatsapp_messages'::regclass
union all (select 'coluna', k.key, pg_size_pretty(sum(octet_length(k.value))) from m, jsonb_each_text(to_jsonb(m)) k where k.value is not null group by k.key order by sum(octet_length(k.value)) desc limit 8);

-- 0.11 Empresas que existem de verdade (a 0.4 é contagem estimada)
select left(c.id::text, 8) as empresa, left(to_jsonb(c)->>'created_at', 10) as criada_em, to_jsonb(c)->'features' as chaves,
       (select count(*) from public.user_profiles u where u.company_id = c.id) as usuarios
  from public.companies c order by 2;


-- ============================================================================
-- PARTE 1 — estrutura (aditiva). Pode rodar de novo.
-- ============================================================================
begin;

create table if not exists public.whatsapp_lines (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  instance_name text not null,
  phone         text,                          -- só dígitos, como a Evolution informa; null = ainda não se sabe
  is_primary    boolean not null default true, -- a linha usada quando nada diz qual (hoje: a única)
  started_at    timestamptz,                   -- início do período atual; null = desde sempre
  ended_at      timestamptz,                   -- encerrada = ARQUIVADA; null = ativa
  cold_at       timestamptz,                   -- exportada e tirada do banco (camada fria)
  created_at    timestamptz not null default now()
);
create unique index if not exists whatsapp_lines_phone   on public.whatsapp_lines (company_id, phone) where phone is not null;
create unique index if not exists whatsapp_lines_active  on public.whatsapp_lines (instance_name) where ended_at is null;
create unique index if not exists whatsapp_lines_primary on public.whatsapp_lines (company_id) where ended_at is null and is_primary;

alter table public.conversations     add column if not exists line_id uuid references public.whatsapp_lines(id) on delete set null;
alter table public.conversations     add column if not exists last_message_at timestamptz;
alter table public.whatsapp_messages add column if not exists line_id uuid references public.whatsapp_lines(id) on delete set null;
alter table public.whatsapp_groups   add column if not exists line_id uuid references public.whatsapp_lines(id) on delete set null;

-- Uma linha por empresa que já tem WhatsApp. Tudo o que existe é dela: nenhuma mudança na tela.
-- Parte dos dados, e não só de whatsapp_instances: em produção ela está vazia (0.9). O nome da
-- instância é sempre flowmate-<empresa>.
insert into public.whatsapp_lines (company_id, instance_name, phone)
select e.id, coalesce(i.instance_name, 'flowmate-' || e.id),
       coalesce(nullif(regexp_replace(regexp_replace(coalesce(i.phone, ''), '[:@].*', ''), '\D', '', 'g'), ''),
                (select case when n.status = 'connected' then n.new_phone else n.old_phone end   -- no meio de uma troca: ainda é o antigo
                   from public.whatsapp_number_changes n
                  where n.company_id = e.id and n.status <> 'failed' order by n.requested_at desc limit 1))
  from public.companies e
  left join public.whatsapp_instances i on i.company_id = e.id
 where e.id in (select company_id from public.whatsapp_messages union select company_id from public.conversations
                union select company_id from public.whatsapp_groups union select company_id from public.whatsapp_number_changes
                union select company_id from public.whatsapp_instances)
   and not exists (select 1 from public.whatsapp_lines l where l.company_id = e.id);

update public.conversations c     set line_id = l.id from public.whatsapp_lines l where l.company_id = c.company_id and l.ended_at is null and l.is_primary and c.line_id is null;
update public.whatsapp_messages m set line_id = l.id from public.whatsapp_lines l where l.company_id = m.company_id and l.ended_at is null and l.is_primary and m.line_id is null;
update public.whatsapp_groups g   set line_id = l.id from public.whatsapp_lines l where l.company_id = g.company_id and l.ended_at is null and l.is_primary and g.line_id is null;

update public.conversations c set last_message_at = x.t
  from (select line_id, remote_jid, to_timestamp(max(timestamp)) as t from public.whatsapp_messages group by 1, 2) x
 where x.line_id = c.line_id and x.remote_jid = c.remote_jid and c.last_message_at is distinct from x.t;

-- Quem gravar sem dizer a linha (o código de hoje) cai na linha principal ativa da empresa.
create or replace function public.trg_default_line() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.line_id is null then
    select id into new.line_id from public.whatsapp_lines
     where company_id = new.company_id and ended_at is null and is_primary;
  end if;
  return new;
end $$;
drop trigger if exists default_line on public.conversations;
create trigger default_line before insert on public.conversations     for each row execute function public.trg_default_line();
drop trigger if exists default_line on public.whatsapp_messages;
create trigger default_line before insert on public.whatsapp_messages for each row execute function public.trg_default_line();
drop trigger if exists default_line on public.whatsapp_groups;
create trigger default_line before insert on public.whatsapp_groups   for each row execute function public.trg_default_line();

-- Última mensagem da conversa, em lote (uma vez por insert, não por linha). Nunca derruba a gravação.
create or replace function public.trg_last_message() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  begin
    update public.conversations c set last_message_at = x.t
      from (select company_id, line_id, remote_jid, to_timestamp(max(timestamp)) as t from novas group by 1, 2, 3) x
     where c.company_id = x.company_id and c.line_id = x.line_id and c.remote_jid = x.remote_jid   -- usa conversations_line_jid
       and (c.last_message_at is null or c.last_message_at < x.t);
  exception when others then raise warning '[lines] last_message_at não atualizado: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists last_message on public.whatsapp_messages;
create trigger last_message after insert on public.whatsapp_messages
  referencing new table as novas for each statement execute function public.trg_last_message();
-- Conversa criada depois da mensagem (importação): já nasce com a data certa.
create or replace function public.trg_conversation_last_message() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.last_message_at is null then
    select to_timestamp(max(timestamp)) into new.last_message_at from public.whatsapp_messages
     where line_id = new.line_id and remote_jid = new.remote_jid;
  end if;
  return new;
end $$;
drop trigger if exists last_message_ins on public.conversations;   -- nome depois de default_line: a ordem é alfabética
create trigger last_message_ins before insert on public.conversations for each row execute function public.trg_conversation_last_message();

-- O número que conectou. Mesmo número: nada muda. Número diferente: encerra (arquiva) a linha
-- atual e abre outra. Número que já foi da empresa: a linha dele volta a ficar ativa.
create or replace function public.connect_whatsapp_line(p_company uuid, p_instance text, p_phone text, p_at timestamptz default now())
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare cur public.whatsapp_lines; v_id uuid; v_primary boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_instance, 0));
  select * into cur from public.whatsapp_lines where instance_name = p_instance and ended_at is null;
  if p_phone is null or p_phone = '' or cur.phone = p_phone then return cur.id; end if;
  -- Evento atrasado (p_at = hora do EVENTO, de antes do período atual): não reabre o número antigo.
  if p_at < cur.started_at then return cur.id; end if;
  if cur.id is not null and cur.phone is null
     and not exists (select 1 from public.whatsapp_lines where company_id = p_company and phone = p_phone) then
    update public.whatsapp_lines set phone = p_phone where id = cur.id;
    return cur.id;
  end if;
  v_primary := coalesce(cur.is_primary, not exists (select 1 from public.whatsapp_lines where company_id = p_company and ended_at is null and is_primary));
  update public.whatsapp_lines set ended_at = p_at where id = cur.id;
  update public.whatsapp_lines set ended_at = null, cold_at = null, started_at = p_at, instance_name = p_instance, is_primary = v_primary
   where company_id = p_company and phone = p_phone returning id into v_id;
  if v_id is null then
    insert into public.whatsapp_lines (company_id, instance_name, phone, is_primary, started_at)
    values (p_company, p_instance, p_phone, v_primary, case when cur.id is null then null else p_at end) returning id into v_id;
  end if;
  return v_id;
end $$;

-- Índices das listas. line_id já é de uma empresa só, então company_id não precisa entrar nos de
-- mensagem (a tabela que mais cresce). "Arquivado" não vira coluna: é a linha estar encerrada.
-- As duas únicas por linha convivem com as antigas (que a PARTE 2 tira): o código novo já usa estas.
create unique index if not exists conversations_line_jid   on public.conversations (company_id, line_id, remote_jid);
create unique index if not exists whatsapp_groups_line_jid on public.whatsapp_groups (company_id, line_id, jid);
create index if not exists conversations_line_recent on public.conversations (line_id, last_message_at desc nulls last, id desc);
create index if not exists conversations_line_state  on public.conversations (line_id, updated_at desc nulls last, id desc);
create index if not exists whatsapp_messages_line_chat on public.whatsapp_messages (line_id, remote_jid, timestamp desc nulls last, id desc);
create index if not exists whatsapp_messages_line_time on public.whatsapp_messages (line_id, timestamp desc nulls last, id desc);

-- Tela: linha encerrada só para o admin. Política RESTRITIVA: soma às atuais, sem trocá-las. Vale
-- até para aba antiga aberta. (Hoje todas as linhas estão ativas: ninguém vê diferença.)
create or replace function public.my_visible_line_ids() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select id from public.whatsapp_lines
   where company_id = public.get_my_company_id() and (ended_at is null or public.get_my_role() = 'admin');
$$;
alter table public.whatsapp_lines enable row level security;
drop policy if exists tenant_read on public.whatsapp_lines;
create policy tenant_read on public.whatsapp_lines for select to authenticated
  using (id in (select public.my_visible_line_ids()));
do $$ declare t text; begin
  foreach t in array array['conversations','whatsapp_messages','whatsapp_groups'] loop
    execute format('drop policy if exists line_visible on public.%I', t);
    execute format('create policy line_visible on public.%I as restrictive for select to authenticated using (line_id is null or line_id in (select public.my_visible_line_ids()))', t);
  end loop;
end $$;

-- Camada fria (pronta e DESLIGADA: nada lê nem grava aqui ainda) e tamanho do banco para o alerta
create table if not exists public.line_exports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  line_id uuid not null references public.whatsapp_lines(id) on delete cascade,
  status text not null default 'exporting' check (status in ('exporting','exported','verified','purging','purged','failed')),
  path text, sha256 text, bytes bigint,
  conversations_count integer, messages_count integer,
  error text, started_at timestamptz not null default now(), verified_at timestamptz, purged_at timestamptz
);
create unique index if not exists line_exports_open on public.line_exports (line_id) where status not in ('purged','failed');
alter table public.line_exports enable row level security;                     -- só o servidor
insert into storage.buckets (id, name, public) values ('line-archive', 'line-archive', false) on conflict (id) do nothing;

create or replace function public.database_size_bytes() returns bigint
language sql stable security definer set search_path = pg_catalog as $$ select pg_database_size(current_database()) $$;

revoke execute on function public.connect_whatsapp_line(uuid, text, text, timestamptz), public.database_size_bytes() from public, anon, authenticated;
grant  execute on function public.connect_whatsapp_line(uuid, text, text, timestamptz), public.database_size_bytes() to service_role;
revoke execute on function public.my_visible_line_ids() from public, anon;
grant  execute on function public.my_visible_line_ids() to authenticated;
commit;

-- 1.9 Conferência da PARTE 1. Esperado: os três "sem_linha" = 0 e linhas = empresas com WhatsApp.
--     linhas_sem_numero > 0: me avise ANTES do código novo (a linha adotaria o próximo número).
select (select count(*) from public.whatsapp_lines) as linhas,
       (select count(*) from public.companies where id in (select company_id from public.whatsapp_messages union select company_id from public.conversations
          union select company_id from public.whatsapp_groups union select company_id from public.whatsapp_number_changes
          union select company_id from public.whatsapp_instances)) as empresas_com_whatsapp,
       (select count(*) from public.conversations where line_id is null)     as conversas_sem_linha,
       (select count(*) from public.whatsapp_messages where line_id is null) as mensagens_sem_linha,
       (select count(*) from public.whatsapp_groups where line_id is null)   as grupos_sem_linha,
       (select count(*) from public.whatsapp_lines where phone is null)      as linhas_sem_numero;


-- ============================================================================
-- PARTE 2 — ⛔ SÓ DEPOIS DO MEU AVISO (código novo no ar). Ajuste único da troca de 30/12.
-- Separa o que está misturado: cada mensagem vai para a linha do número que estava conectado na hora
-- dela. Conversa com mensagens dos dois números vira duas (mesmo contato). Aceita mais de uma troca
-- no período. Empresa sem troca registrada só ganha o registro das conversas que faltavam (0.6b).
-- Uma transação; se algo não bater, desfaz tudo. Rode em horário parado: as mensagens que chegarem
-- esperam os poucos segundos dela. Antes: PARTE 1 de novo e 1.9 com "sem_linha" = 0.
-- ============================================================================
begin;
do $$ begin
  if to_regclass('public._lines_bak_messages') is not null then
    raise exception 'A PARTE 2 já rodou (as cópias _lines_bak_* existem). Confira a PARTE 3.';
  end if;
end $$;
lock table public.whatsapp_messages, public.conversations, public.whatsapp_groups in share row exclusive mode;

-- 2.1 Sai a chave única antiga, só por empresa + telefone (a por linha existe desde a PARTE 1)
do $$ declare r record; n integer := 0; begin
  for r in select i.indexrelid::regclass as idx, i.indrelid::regclass as tab, k.conname
             from pg_index i left join pg_constraint k on k.conindid = i.indexrelid
            where i.indisunique and not i.indisprimary
              and i.indrelid in ('public.conversations'::regclass, 'public.whatsapp_groups'::regclass)
              and (select array_agg(a.attname::text order by a.attname) from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any (i.indkey))
                  in (array['company_id','remote_jid'], array['company_id','jid']) loop
    if r.conname is not null then execute format('alter table %s drop constraint %I', r.tab, r.conname);
    else execute format('drop index %s', r.idx); end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'A chave única antiga não existe: a PARTE 2 já rodou. Nada foi alterado.'; end if;
end $$;

-- 2.2 Períodos: qual número estava conectado em cada intervalo
create temp table _eras on commit drop as
with t as (
  select company_id, old_phone, new_phone, coalesce(disconnected_at, connected_at) as cut,
         row_number() over w as n, lead(coalesce(disconnected_at, connected_at)) over w as next_cut
    from public.whatsapp_number_changes where status = 'connected' and new_phone is not null
  window w as (partition by company_id order by requested_at))
select company_id, coalesce(old_phone, 'desconhecido') as phone, null::timestamptz as from_at, cut as to_at from t where n = 1
union all
select company_id, new_phone, cut, next_cut from t;

do $$ declare v integer; begin
  select count(*) into v from _eras e where e.to_at is null and not exists
    (select 1 from public.whatsapp_lines l where l.company_id = e.company_id and l.ended_at is null and l.is_primary);
  if v > 0 then raise exception 'Empresa com troca registrada e sem linha ativa (%). Rode a PARTE 1. Nada foi alterado.', v; end if;
  select count(*) into v from _eras e join public.whatsapp_lines l on l.company_id = e.company_id and l.ended_at is null and l.is_primary
   where e.to_at is null and l.phone is distinct from e.phone and l.phone is not null;
  if v > 0 then raise exception 'O número ativo não é o da última troca registrada (% empresa). Nada foi alterado; me avise.', v; end if;
end $$;

create table public._lines_bak_lines as select l.* from public.whatsapp_lines l where l.company_id in (select company_id from _eras);

-- 2.3 A linha da PARTE 1 fica com o número atual; os anteriores viram linhas encerradas
update public.whatsapp_lines l set phone = e.phone, started_at = e.from_at
  from _eras e where e.to_at is null and l.company_id = e.company_id and l.ended_at is null and l.is_primary;
insert into public.whatsapp_lines (company_id, instance_name, phone, is_primary, started_at, ended_at)
select l.company_id, l.instance_name, e.phone, l.is_primary, case when bool_or(e.from_at is null) then null else min(e.from_at) end, max(e.to_at)
  from _eras e join public.whatsapp_lines l on l.company_id = e.company_id and l.ended_at is null and l.is_primary
 where e.phone <> l.phone
 group by l.company_id, l.instance_name, l.is_primary, e.phone
on conflict do nothing;

create temp table _era_line on commit drop as
select e.*, l.id as line_id, extract(epoch from e.from_at)::bigint as from_s, extract(epoch from e.to_at)::bigint as to_s
  from _eras e join public.whatsapp_lines l on l.company_id = e.company_id and l.phone = e.phone;

update public.whatsapp_lines set phone = null where phone = 'desconhecido';   -- a tela mostra "número não identificado"

-- 2.4 Mensagens → linha do período delas (cópia de onde estavam antes)
create table public._lines_bak_messages as
select m.id, m.line_id, m.conversation_id from public.whatsapp_messages m
 where m.company_id in (select company_id from _eras);
alter table public._lines_bak_messages add primary key (id);
update public.whatsapp_messages m set line_id = e.line_id
  from _era_line e
 where m.company_id = e.company_id and m.line_id is distinct from e.line_id
   and coalesce(m.timestamp, 0) >= coalesce(e.from_s, 0) and (e.to_s is null or coalesce(m.timestamp, 0) < e.to_s);

-- 2.5 Conversas: a original vai para a linha de quando foi criada; para cada outra linha em que
--     também houve mensagem, uma conversa nova com o mesmo contato e o mesmo estado (se um atendente
--     estava na conversa, ela continua com o atendente).
create table public._lines_bak_conversations as
select c.id, c.line_id, c.last_message_at, false as nova from public.conversations c
 where c.company_id in (select company_id from _eras);
update public.conversations c set line_id = e.line_id
  from _era_line e
 where c.company_id = e.company_id and c.line_id is distinct from e.line_id
   and coalesce(c.created_at, 'epoch') >= coalesce(e.from_at, 'epoch') and (e.to_at is null or coalesce(c.created_at, 'epoch') < e.to_at);
with novas as (
  insert into public.conversations (company_id, line_id, contact_id, remote_jid, state, state_since, state_by, created_at, updated_at)
  select c.company_id, x.line_id, c.contact_id, c.remote_jid, c.state, c.state_since, c.state_by, coalesce(to_timestamp(x.t), c.created_at), c.updated_at
    from public.conversations c
    join (select company_id, line_id, remote_jid, min(timestamp) as t from public.whatsapp_messages
           where company_id in (select company_id from _eras) group by 1, 2, 3) x
      on x.company_id = c.company_id and x.remote_jid = c.remote_jid and x.line_id <> c.line_id
  on conflict (company_id, line_id, remote_jid) do nothing
  returning id, line_id)
insert into public._lines_bak_conversations (id, line_id, nova) select id, line_id, true from novas;
-- etiquetas de usuário da conversa valem nos dois números (a de sistema o gatilho já pôs)
insert into public.conversation_labels (company_id, conversation_id, label_id, source)
select n.company_id, n.id, cl.label_id, cl.source
  from public._lines_bak_conversations b
  join public.conversations n on n.id = b.id and b.nova
  join public.conversations o on o.company_id = n.company_id and o.remote_jid = n.remote_jid and o.id <> n.id
  join public._lines_bak_conversations bo on bo.id = o.id and not bo.nova
  join public.conversation_labels cl on cl.conversation_id = o.id
  join public.labels l on l.id = cl.label_id and l.kind = 'user'
on conflict do nothing;
-- conversas que só tinham mensagem (importação), em todas as empresas: sem registro, sumiriam da lista.
-- Nascem sem contato: quem liga ao CRM é o código novo, com a regra de telefone dele (9º dígito).
insert into public.conversations (company_id, line_id, remote_jid, created_at)
select m.company_id, m.line_id, m.remote_jid, coalesce(to_timestamp(min(m.timestamp)), now()) from public.whatsapp_messages m
 where m.company_id is not null and m.line_id is not null and m.remote_jid not like '%@broadcast' and m.remote_jid not like '%@newsletter'
   and not exists (select 1 from public.conversations c where c.company_id = m.company_id and c.line_id = m.line_id and c.remote_jid = m.remote_jid)
 group by 1, 2, 3
on conflict (company_id, line_id, remote_jid) do nothing;

update public.whatsapp_messages m set conversation_id = c.id
  from public.conversations c
 where c.company_id = m.company_id
   and c.line_id = m.line_id and c.remote_jid = m.remote_jid and m.conversation_id is distinct from c.id;
update public.conversations c set last_message_at = (select to_timestamp(max(m.timestamp)) from public.whatsapp_messages m where m.line_id = c.line_id and m.remote_jid = c.remote_jid)
 where c.company_id in (select company_id from _eras);

-- 2.6 Grupos: ficam na linha atual os que tiveram mensagem ou foram criados no período dela; os
--     outros vão para a do número anterior. Se o número novo também participa, "Importar conversas"
--     traz o grupo de novo, na linha certa.
create table public._lines_bak_groups as
select g.id, g.line_id from public.whatsapp_groups g where g.company_id in (select company_id from _eras);
update public.whatsapp_groups g set line_id = e.line_id
  from _era_line e
 where g.company_id = e.company_id and g.line_id is distinct from e.line_id
   and g.created_at >= coalesce(e.from_at, 'epoch') and (e.to_at is null or g.created_at < e.to_at)
   and not exists (select 1 from public.whatsapp_messages m where m.line_id = g.line_id and m.remote_jid = g.jid);
-- grupo com mensagens nos dois números: cópia na outra linha, para o arquivado não perder o nome
insert into public.whatsapp_groups (company_id, line_id, instance_name, jid, name, description, participant_phones, created_by, created_at, updated_at)
select g.company_id, x.line_id, g.instance_name, g.jid, g.name, g.description, g.participant_phones, g.created_by, g.created_at, g.updated_at
  from public.whatsapp_groups g
  join (select distinct company_id, line_id, remote_jid from public.whatsapp_messages where company_id in (select company_id from _eras) and remote_jid like '%@g.us') x
    on x.company_id = g.company_id and x.remote_jid = g.jid and x.line_id <> g.line_id
on conflict (company_id, line_id, jid) do nothing;

alter table public._lines_bak_lines         enable row level security;
alter table public._lines_bak_messages      enable row level security;
alter table public._lines_bak_conversations enable row level security;
alter table public._lines_bak_groups        enable row level security;

-- 2.7 Trava: se qualquer conta não fechar, desfaz tudo.
do $$ declare v_perdidas bigint; v_fora bigint; v_sem bigint; v_trocada bigint; begin
  select count(*) into v_perdidas from public._lines_bak_messages b left join public.whatsapp_messages m on m.id = b.id where m.id is null;
  -- mensagem numa linha cujo número não estava conectado na hora dela
  select count(*) into v_fora from public.whatsapp_messages m where m.company_id in (select company_id from _eras) and not exists
    (select 1 from _era_line e where e.line_id = m.line_id and coalesce(m.timestamp, 0) >= coalesce(e.from_s, 0) and (e.to_s is null or coalesce(m.timestamp, 0) < e.to_s));
  select count(*) into v_sem from public.whatsapp_messages m where m.company_id in (select company_id from _eras) and m.line_id is null;
  select count(*) into v_trocada from public.whatsapp_messages m join public.conversations c on c.id = m.conversation_id where c.line_id is distinct from m.line_id;
  if v_perdidas + v_fora + v_sem + v_trocada > 0 then
    raise exception 'Conferência falhou (perdidas %, fora do período %, sem linha %, em conversa de outra linha %). Nada foi alterado.', v_perdidas, v_fora, v_sem, v_trocada;
  end if;
end $$;
commit;


-- ============================================================================
-- PARTE 3 — conferência DEPOIS (só leitura)
-- ============================================================================
-- 3.1 O que ficou em cada linha (a encerrada é o "Número anterior")
select left(l.company_id::text, 8) as empresa, right(l.phone, 4) as numero, case when l.ended_at is null then 'ATIVA' else 'arquivada' end as situacao,
       l.started_at, l.ended_at,
       (select count(*) from public.conversations c where c.line_id = l.id and c.remote_jid not like '%@g.us') as conversas,
       (select count(*) from public.whatsapp_groups g where g.line_id = l.id) as grupos,
       (select count(*) from public.whatsapp_messages m where m.line_id = l.id) as mensagens
  from public.whatsapp_lines l order by 1, l.ended_at nulls first;

-- 3.2 Esperado: tudo 0. Se só "mensagem_em_conversa_de_outra_linha" vier > 0, foi mensagem que chegou
--     durante a PARTE 2: rode de novo apenas o "update ... set conversation_id = c.id" da 2.5.
--     E contatos/leads/notas iguais aos da 0.2 (nada deste arquivo os toca).
select (select count(*) from public.whatsapp_messages m join public.whatsapp_lines l on l.id = m.line_id
         where l.ended_at is null and l.started_at is not null and m.timestamp < extract(epoch from l.started_at)
           and not exists (select 1 from public.whatsapp_number_changes n where n.company_id = l.company_id and n.old_phone = l.phone)) as antigas_na_linha_ativa,
       (select count(*) from (select 1 from public.conversations group by company_id, line_id, remote_jid having count(*) > 1) x) as conversas_repetidas,
       (select count(*) from public.whatsapp_messages m join public.conversations c on c.id = m.conversation_id where c.line_id <> m.line_id) as mensagem_em_conversa_de_outra_linha,
       (select count(*) from public.conversations c where c.line_id is null) + (select count(*) from public.whatsapp_messages where line_id is null) as sem_linha;

-- 3.3 EXPLAIN depois — lista do Chats (só as conversas da linha atual, com a última mensagem)
explain (analyze, buffers)
select c.id, c.remote_jid, c.contact_id, c.state, c.last_message_at, m.content, m.from_me, m.message_type
  from public.conversations c
  left join lateral (select content, from_me, message_type from public.whatsapp_messages m
                      where m.line_id = c.line_id and m.remote_jid = c.remote_jid order by timestamp desc nulls last, id desc limit 1) m on true
 where c.line_id = (select id from public.whatsapp_lines where ended_at is null and is_primary order by created_at limit 1)
 order by c.last_message_at desc nulls last, c.id desc limit 50;

-- 3.4 EXPLAIN depois — GET /v1/conversations
explain (analyze, buffers) select id, remote_jid, contact_id, state, state_since, state_by, updated_at from public.conversations
 where line_id = (select id from public.whatsapp_lines where ended_at is null and is_primary order by created_at limit 1)
 order by updated_at desc nulls last, id desc limit 20;

-- Passadas duas semanas sem problema, as cópias podem sair (isso encerra o rollback da PARTE 2):
-- drop table public._lines_bak_lines, public._lines_bak_messages, public._lines_bak_conversations, public._lines_bak_groups;


-- ============================================================================
-- ROLLBACK (comentado)
-- ============================================================================
-- ── Da PARTE 2: volta tudo para uma linha só, em todas as empresas (inclusive as que trocaram de
-- ── número depois). Antes: voltar o código à versão anterior. Conversa que existia nos dois números é
-- ── juntada na mais antiga (vale o estado dela). Nenhuma mensagem se perde.
-- begin;
-- lock table public.whatsapp_messages, public.conversations, public.whatsapp_groups in share row exclusive mode;
-- create temp table _rb on commit drop as
-- select l.company_id, l.id as line_id from public.whatsapp_lines l where l.ended_at is null and l.is_primary;
-- update public.whatsapp_messages m set line_id = r.line_id from _rb r where m.company_id = r.company_id and m.line_id is distinct from r.line_id;
-- create temp table _keep on commit drop as
-- select c.company_id, c.remote_jid, (array_agg(c.id order by coalesce(b.nova, true), c.created_at, c.id))[1] as id   -- prefere a original: o n8n pode ter guardado o id
--   from public.conversations c join _rb using (company_id) left join public._lines_bak_conversations b on b.id = c.id group by 1, 2;
-- update public.whatsapp_messages m set conversation_id = k.id from _keep k where m.company_id = k.company_id and m.remote_jid = k.remote_jid and m.conversation_id is distinct from k.id;
-- update public.outbound_messages o set conversation_id = k.id from public.conversations c join _keep k on k.company_id = c.company_id and k.remote_jid = c.remote_jid where o.conversation_id = c.id and c.id <> k.id;
-- delete from public.conversations c using _keep k where c.company_id = k.company_id and c.remote_jid = k.remote_jid and c.id <> k.id;
-- update public.conversations c set line_id = r.line_id from _rb r where c.company_id = r.company_id and c.line_id is distinct from r.line_id;
-- create temp table _keepg on commit drop as
-- select g.company_id, g.jid, (array_agg(g.id order by g.created_at, g.id))[1] as id from public.whatsapp_groups g join _rb using (company_id) group by 1, 2;
-- delete from public.whatsapp_groups g using _keepg k where g.company_id = k.company_id and g.jid = k.jid and g.id <> k.id;
-- update public.whatsapp_groups g set line_id = r.line_id from _rb r where g.company_id = r.company_id and g.line_id is distinct from r.line_id;
-- delete from public.whatsapp_lines l using _rb r where l.company_id = r.company_id and l.id <> r.line_id;
-- update public.whatsapp_lines l set phone = coalesce(l.phone, b.phone), started_at = b.started_at, ended_at = b.ended_at from public._lines_bak_lines b where b.id = l.id;
-- create unique index conversations_company_jid_uniq on public.conversations (company_id, remote_jid);
-- create unique index whatsapp_groups_company_jid_uniq on public.whatsapp_groups (company_id, jid);
-- drop table public._lines_bak_lines, public._lines_bak_messages, public._lines_bak_conversations, public._lines_bak_groups;
-- commit;
--
-- ── Da PARTE 1 (só depois do rollback da PARTE 2, se ela rodou):
-- begin;
-- drop policy if exists line_visible on public.conversations;
-- drop policy if exists line_visible on public.whatsapp_messages;
-- drop policy if exists line_visible on public.whatsapp_groups;
-- drop trigger if exists last_message on public.whatsapp_messages;
-- drop trigger if exists last_message_ins on public.conversations;
-- drop trigger if exists default_line on public.conversations;
-- drop trigger if exists default_line on public.whatsapp_messages;
-- drop trigger if exists default_line on public.whatsapp_groups;
-- alter table public.conversations drop column line_id, drop column last_message_at;
-- alter table public.whatsapp_messages drop column line_id;
-- alter table public.whatsapp_groups drop column line_id;
-- drop table public.line_exports;
-- drop function public.my_visible_line_ids() cascade;
-- drop table public.whatsapp_lines;
-- drop function public.connect_whatsapp_line(uuid, text, text, timestamptz), public.database_size_bytes(), public.trg_default_line(), public.trg_last_message(), public.trg_conversation_last_message();
-- commit;
-- (o bucket line-archive, vazio, pode ficar)
