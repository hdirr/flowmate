# Roteiro — sessão com o tutor: agendador, alertas, e-mail e disco

> **CONCLUÍDO em 30/12/2026.** Resultados no fim. Serve ainda para desfazer um passo ou parar o agendador.

Uma sessão só, nesta ordem. Cada passo diz **onde**, **o que fazer**, **como validar** e **como desfazer**.
Substitui os blocos B e C do `ROTEIRO-SESSAO-TUTOR-1.md`.

**Regras**
- Nenhum valor de segredo vai para chat, repositório ou print: só cofre e painéis.
- Validação diferente do esperado: **pare no passo** e me mande o resultado (sem segredo).
- Na Vercel, variável nova só vale depois de um **Redeploy**.
- No SQL Editor, rode **um bloco por vez**: ele só mostra o resultado do último comando.

**Freio de emergência** (Supabase → SQL Editor; para tudo em até 1 minuto):
```sql
select cron.unschedule('flowmate-jobs');
```

## Ordem e por quê
| Passo | Painel | Muda o quê |
| --- | --- | --- |
| 0. Antes | navegador | nada |
| 1. Criar os acessos | Railway e Resend | nada no FlowMate |
| 2. Variáveis + redeploy | Vercel | a rota do job passa a aceitar o segredo |
| 3. Agendador (PARTE 7) | Supabase | o job roda a cada minuto, sem nada ligado |
| 4. Testar o e-mail | Supabase | um alerta fictício |
| 5. `OPS_ALERTS=on` + redeploy | Vercel | alertas de Evolution fora e de disco |
| 6. Alertas da linha | Supabase | linha desconectada ou silenciosa, só na sua empresa |
| 7. Fechamento | Supabase | limpeza do histórico do agendador |

Os segredos vêm antes do agendador para ele já nascer respondendo 200. O e-mail é testado antes de ligar os
alertas, para o primeiro alerta real não se perder.

---

## 0. Antes
- Abrir `https://flowmate-ashy.vercel.app/api/whatsapp/health?probe=1` → `{"ok":true,"failing":[]}`.
- No PowerShell:
  ```powershell
  curl.exe -s -o NUL -w "%{http_code}" -X POST https://flowmate-ashy.vercel.app/api/whatsapp/jobs
  ```
  → **503** (ainda sem `JOBS_SECRET`).
- Ter à mão no cofre o `JOBS_SECRET`.

## 1. Criar os acessos
**Railway** → projeto `triumphant-unity` → **Settings** → **Tokens**:
1. Criar um token com o nome `flowmate-disco`, ambiente **production**. Tem de ser esta página, **dentro do
   projeto**; a página de tokens da conta cria token de conta, que não queremos.
2. Copiar para o cofre. Ele aparece uma vez só.

**Resend** (resend.com):
1. Criar a conta com o e-mail que vai **receber** os alertas. Sem domínio verificado, o Resend só entrega no
   e-mail da própria conta.
2. **API Keys** → criar uma, permissão só de envio (*Sending access*). Copiar para o cofre.

**Desfazer:** apagar o token e a chave nos mesmos lugares.

## 2. Variáveis na Vercel
**Vercel** → projeto → **Settings** → **Environment Variables**, ambiente **Production**:

| Nome | Valor |
| --- | --- |
| `JOBS_SECRET` | o do cofre |
| `RAILWAY_PROJECT_TOKEN` | o do passo 1, sem espaço nem quebra de linha |
| `RESEND_API_KEY` | a do passo 1 |
| `OPS_ALERT_EMAIL` | o mesmo e-mail da conta do Resend |

**Não criar agora** o `OPS_ALERTS`: é o passo 5. Depois: **Deployments** → último de Production → **⋯** →
**Redeploy** → esperar "Ready".

**Validar:** o mesmo `curl.exe` do passo 0 → **401**. Ainda 503: o redeploy não pegou a variável.
**Desfazer:** apagar as variáveis e Redeploy (volta a 503).

## 3. Agendador (PARTE 7 do `supabase_cf_a.sql`)
**Supabase** → **SQL Editor**. São os mesmos comandos da PARTE 7, já sem os comentários.

**3.1**
```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;
```

**3.2** Trocar `COLE_AQUI_O_JOBS_SECRET` **nos dois lugares** pelo valor do cofre:
```sql
do $vault$ begin
  if exists (select 1 from vault.secrets where name = 'flowmate_jobs_secret') then
    perform vault.update_secret((select id from vault.secrets where name = 'flowmate_jobs_secret'), 'COLE_AQUI_O_JOBS_SECRET');
  else
    perform vault.create_secret('COLE_AQUI_O_JOBS_SECRET', 'flowmate_jobs_secret');
  end if;
end $vault$;
```
**Logo depois, apagar esse snippet do SQL Editor**, porque o valor fica salvo nele.
Se o painel tiver a tela do **Vault** (em Integrations), é melhor criar o segredo por lá, com o nome exato
`flowmate_jobs_secret`, e pular este comando: assim o valor nem passa pelo SQL.

**3.3** Conferir sem mostrar o valor:
```sql
select length(decrypted_secret) as tamanho,
       decrypted_secret !~ '\s' as sem_espacos,
       decrypted_secret <> 'COLE_AQUI_O_JOBS_SECRET' as foi_trocado
  from vault.decrypted_secrets where name = 'flowmate_jobs_secret';
```
→ 1 linha, o tamanho do segredo do cofre (64, se veio do comando do roteiro 1) e os dois `true`.

**3.4** Conferir que não há evento antigo esperando na fila (o job o processaria, mesmo com as chaves desligadas):
```sql
select count(*) as na_fila from public.inbound_events where status in ('pending', 'processing', 'failed');
```
→ **0**. Se vier mais, pare e me avise.

**3.5** Agendar:
```sql
select cron.schedule('flowmate-jobs', '* * * * *', $job$
  select net.http_post(
    url := 'https://flowmate-ashy.vercel.app/api/whatsapp/jobs',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-jobs-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'flowmate_jobs_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 25000);
$job$);
```

**Validar**, depois de 3 minutos:
```sql
select created, status_code, timed_out, error_msg, content like '%"error"%' as tem_erro, left(content, 300) as resposta
  from net._http_response order by created desc limit 5;
```
→ uma linha por minuto, `status_code` **200** e `tem_erro` **false**. Os dois: a rota responde 200 mesmo quando uma parte
falha por dentro.

| Veio | Causa |
| --- | --- |
| 200 com `tem_erro` true | uma parte falhou: me mandar a coluna `resposta` |
| 401 | o valor do Vault difere do da Vercel: refazer o 3.2 |
| 503 | o redeploy do passo 2 não foi feito |
| `timed_out` true, ou 504 | a função passou do tempo: rodar o freio e me avisar |
| nenhuma linha | `select jobid, schedule, active from cron.job where jobname = 'flowmate-jobs';` precisa dar 1 linha, `active` true |

**O que já roda aqui:** nada de novo para o cliente. As chaves por empresa seguem desligadas. A única limpeza é a
antiga, de eventos concluídos há mais de 30 dias em `inbound_events`, que só recebe dados com a chave `inbound_inbox`.

**Desfazer:** o freio e, se for definitivo, `delete from vault.secrets where name = 'flowmate_jobs_secret';`

## 4. Testar o e-mail
**4.1** Criar um alerta fictício:
```sql
insert into public.ops_alerts (kind, subject, detail) values ('teste', 'roteiro', 'Teste do e-mail de alertas. Pode ignorar.');
```
Em até 2 minutos chega "[FlowMate] teste: roteiro". Ver também o spam.

**4.2**
```sql
select kind, opened_at, notified_at from public.ops_alerts where kind = 'teste' and resolved_at is null;
```
→ `notified_at` preenchido.

**4.3** Fechar o teste (**rodar sempre, mesmo se falhou**; senão o job tenta de novo a cada minuto):
```sql
update public.ops_alerts set resolved_at = now() where kind = 'teste' and resolved_at is null;
```
**`notified_at` vazio:** Vercel → **Logs**, buscar `[alerts] e-mail falhou`. 401 ou 403: chave errada, ou
`OPS_ALERT_EMAIL` diferente do e-mail da conta do Resend. Sem nenhuma linha no log: falta uma das duas variáveis.

## 5. Ligar os alertas de infraestrutura
**Vercel** → Environment Variables → `OPS_ALERTS` = `on` (Production) → **Redeploy** → "Ready".

**Validar**, depois de 3 minutos (a medição sai na primeira rodada e depois a cada 15 min, mais ou menos):
```sql
select created, content::jsonb -> 'alerts' as alertas
  from net._http_response
 where status_code = 200 and content like '%"disks"%'
 order by created desc limit 3;
```
→ algo como `{"disks": ["supabase 10%", "railway 35%", …], …}`.

| Veio | Significa |
| --- | --- |
| `supabase` e um `railway` por volume | tudo certo; comparar o do Railway com o painel dele |
| só `supabase`, com `disk_errors: 1` | o Railway recusou. Vercel → Logs, buscar `[disk]`, e me mandar a linha (o token não aparece nela) |
| só `supabase`, sem `disk_errors` | `RAILWAY_PROJECT_TOKEN` não chegou, ou o token é de um ambiente sem volume |
| `railway ?` | o volume existe, mas o Railway não informou o uso: me avise |
| só `railway`, com `disk_errors: 1` | falhou a medição do Supabase: buscar `[disk]` nos Logs e me mandar a linha |
| nenhuma linha | `OPS_ALERTS` não está `on` ou faltou o redeploy |

**Este é o primeiro teste com um token real:** a documentação do Railway não garante que token de projeto leia o uso do
volume. Se for recusado, **não troque por token de conta**: fica só o alerta do Supabase, e o volume é olhado à mão.

**Depois:** alertas `evolution_down` (Evolution fora) e disco a 70% e 85%. Um e-mail por alerta (disco acima de 85% abre os
dois níveis: dois e-mails); fecha sozinho.
**Desfazer:** apagar `OPS_ALERTS` e Redeploy. Alerta aberto nessa hora não fecha sozinho:
`update public.ops_alerts set resolved_at = now() where kind in ('evolution_down', 'disk_high', 'disk_critical') and resolved_at is null;`

## 6. Alertas da linha e aba Saúde (só na sua empresa)
**6.1** Trocar `INICIO_DO_ID` pelos 8 primeiros caracteres do id da sua empresa. Precisa dar **1 linha, a sua**:
```sql
select left(id::text, 8) as empresa, features from public.companies where id::text like 'INICIO_DO_ID%';
```
**6.2**
```sql
update public.companies set features = coalesce(features, '{}'::jsonb) || '{"health": true, "health_alerts": true}'::jsonb
 where id::text like 'INICIO_DO_ID%'
returning left(id::text, 8) as empresa, features;
```
→ **1 linha**, com as duas chaves em `true` e as que já existiam intactas.

**Validar:**
- CRM, como admin → **Configurações** → aba **Saúde**: linha conectada, última recebida recente, sem alerta aberto
  (pode levar 30 s);
- depois de 2 minutos, a empresa está sendo avaliada:
  ```sql
  select created, content::jsonb -> 'alerts' ->> 'checked' as empresas
    from net._http_response where status_code = 200 order by created desc limit 1;
  ```
  → `empresas` = **1**. Com 0, a chave não pegou, e a consulta abaixo viria vazia do mesmo jeito;
- e não há alerta aberto:
  ```sql
  select kind, detail, opened_at, notified_at from public.ops_alerts where resolved_at is null;
  ```
  → nenhuma linha.

**Saber antes:**
- `line_disconnected` abre com mais de 5 min fora;
- `line_silent` só vale para número com movimento em 3 dos 7 dias anteriores. **O seu número é de 30/12**, então ele
  só fica coberto depois de 3 dias completos recebendo mensagens;
- ele só conta 08–20h de segunda a sábado, e
  pode dar alarme falso em feriado ou sábado fechado. Observar uma semana antes de ligar em cliente.

**Desfazer:**
```sql
update public.companies set features = features - 'health' - 'health_alerts' where id::text like 'INICIO_DO_ID%';
```
Alerta de linha aberto nessa hora não fecha sozinho: `update public.ops_alerts set resolved_at = now() where kind like 'line_%' and resolved_at is null;`

## 7. Fechamento
**7.1** O agendador grava uma linha de histórico por minuto, para sempre. Isto apaga **só esse histórico** com mais de 7
dias, uma vez por dia (PARTE 2 do `supabase_retencao.sql`):
```sql
select cron.schedule('flowmate-cron-cleanup', '17 3 * * *', $c$
  delete from cron.job_run_details where end_time < now() - interval '7 days';
$c$);
```
**7.2**
```sql
select jobname, schedule, active from cron.job where jobname like 'flowmate-%' order by 1;
```
→ `flowmate-cron-cleanup` e `flowmate-jobs`, os dois `active` true.

**7.3** Resumo da última hora:
```sql
select status_code, timed_out, content like '%"error"%' as tem_erro, count(*) from net._http_response where created > now() - interval '1 hour' group by 1, 2, 3;
```
→ do passo 3 em diante, só 200 e sem erro (os redeploys não derrubam o serviço).

**7.4** Me mandar os resultados dos passos 3, 4.2, 5, 6 e 7.3. Eu rodo o smoke e atualizo o HANDOFF.

**Opcional:** o agendador não avisa se o Supabase ou a Vercel caírem, porque cai junto. Um monitor gratuito
(UptimeRobot ou BetterStack) no endereço do passo 0, esperando 200, cobre isso.

## Não ligar nesta sessão
| Chave | Por quê |
| --- | --- |
| `COLD_ARCHIVE` | falta o ensaio no bucket real, comigo |
| `COLD_ARCHIVE_PURGE` | **apaga**: falta o ensaio e a função SQL que confere e apaga num passo só |
| `DATA_RETENTION` | **apaga** eventos, envios e alertas antigos; decisão à parte (`RET-1.md`) |
| `reconcile` (empresa) | o defeito que repetia a última janela foi corrigido em 30/12; o primeiro teste com a Evolution real passou em 30/12 (`ROTEIRO-TESTE-RECONCILIACAO.md`) (`CF-A4.md`) |
| `inbound_inbox`, `send_queue` (empresa) | mudam a entrada e o envio de mensagens: uma de cada vez, em outra sessão |

## Resultados (30/12/2026; rodado pelo tutor, informado pelo Agadir)
| Passo | Resultado |
| --- | --- |
| 0 | `health` ok; `/jobs` 503 |
| 2 | 4 variáveis em Production + redeploy; `/jobs` 401 |
| 3 | segredo criado pela tela do Vault (64 caracteres, sem espaços); fila 0; pg_cron 1.6.4, pg_net 0.20.4; 200 por minuto, sem erro nem estouro de tempo |
| 4 | alerta aberto 22:34:06 UTC, avisado 22:35:00 UTC; e-mail recebido; alerta fechado |
| 5 | `supabase 11%`, `railway 10%`, `railway 20%`; nenhum alerta. **Token de projeto lê os volumes** |
| 6 | `health` e `health_alerts` ligadas, as outras chaves intactas; 1 empresa avaliada; nenhum alerta aberto |
| 7 | as duas tarefas ativas; última hora: 14 respostas, todas 200 e sem erro |
| Chats | "Número anterior" mostra as conversas antigas; "Número atual", só as do número novo |

**Conferido pelo Claude depois da sessão:** smoke igual ao anterior, com uma diferença esperada (`/jobs` sem segredo: 503 → 401);
com segredo errado, 401.
