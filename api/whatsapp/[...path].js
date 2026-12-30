import { createClient } from '@supabase/supabase-js';
import { resolveUser, adminClient, instanceNameFor, toWhatsAppNumber, jidFor } from '../_lib/db.js';
import { sendMessage, retryOutbound } from '../_lib/sendMessage.js';
import { parseMessage } from '../_lib/whatsappParse.js';
import { isFeatureOn } from '../_lib/features.js';
import { acceptWebhook, applyConnectionUpdate, handleIncomingMessageLegacy, processDueEvents } from '../_lib/inbound.js';
import { runReconcile } from '../_lib/reconcile.js';
import { lineHealth, probe, evaluateAlerts } from '../_lib/health.js';
import { retentionOn, runRetention } from '../_lib/retention.js';
import { coldOn, runColdArchive } from '../_lib/coldArchive.js';
import { debug } from '../_lib/log.js';
import { saveInstance, statusFromEvolution } from '../_lib/instances.js';
import { changeNumber, numberChangeInfo, currentNumberSince, currentPhone, recordNumberConnected } from '../_lib/numberChange.js';
import { activeLine, companyLines, pickActive, lineIdOf, isArchivedLine, onLine, connectLine, pendingCut, ensureConversations } from '../_lib/lines.js';
import crypto from 'crypto';

// Catch-all do WhatsApp. Consolida connect/send/send-media/status/sync/webhook
// (mantém as URLs antigas) e adiciona os endpoints de GRUPOS:
//   GET  /api/whatsapp/groups          → lista grupos da empresa
//   POST /api/whatsapp/groups          → cria grupo na Evolution a partir de contatos do CRM
//
// O Vercel Hobby limita a 12 serverless functions; este catch-all existe para
// não precisar de arquivo novo a cada rota. NÃO criar api/whatsapp/*.js solto.

const EVOLUTION_URL = process.env.EVOLUTION_API_URL;
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY;

// Chamada à Evolution com log para diagnóstico. Em sucesso loga só o status;
// em falha loga o corpo (sanitizado de segredos) — erro da Evolution vira
// causa visível nos logs do Vercel em vez de black box.
// timeoutMs opcional: estourou → o mesmo retorno de rede indisponível.
async function evo(path, { method = 'GET', body, timeoutMs } = {}) {
  const res = await fetch(`${EVOLUTION_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'apikey': EVOLUTION_KEY },
    body: body ? JSON.stringify(body) : undefined,
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, text: 'rede indisponível', json: null };
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* corpo não-JSON (ex.: página de erro) */ }
  if (!res.ok) {
    const sanitized = text.replace(/(secret=)[^&\s"']+/gi, '$1***').slice(0, 1200);
    console.error(`[whatsapp] ${method} ${path} falhou (${res.status}): ${sanitized}`);
  }
  return { ok: res.ok, status: res.status, text, json };
}

// ─── parser de mensagem: api/_lib/whatsappParse.js ─────────────────────────

// Corpo do webhook no formato da Evolution v2: tudo dentro de `webhook`. Só os
// eventos que o handler consome (menos eventos = menos invocações no Vercel).
function webhookConfig(url) {
  return {
    enabled: true,
    url,
    byEvents: false,
    base64: false,
    events: ['CONNECTION_UPDATE', 'MESSAGES_UPSERT'],
  };
}

// ─── connect ────────────────────────────────────────────────────────────────
async function handleConnect(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    { global: { headers: { Authorization: authHeader } } }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { data: profile } = await supabase
    .from('user_profiles')
    .select('role, company_id')
    .eq('id', user.id)
    .single();

  if (profile?.role !== 'admin') return res.status(403).json({ error: 'Sem permissão' });

  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const instanceName = `flowmate-${profile.company_id}`;
  const webhookUrl = process.env.WEBHOOK_SECRET
    ? `${process.env.APP_URL}/api/whatsapp/webhook?secret=${process.env.WEBHOOK_SECRET}`
    : `${process.env.APP_URL}/api/whatsapp/webhook`;

  // Garante instância: cria se faltar (erro tolerado — pode já existir) e
  // (re)configura o webhook. Falhas da Evolution agora ficam nos logs.
  async function ensureInstance() {
    await evo('/instance/create', {
      method: 'POST',
      body: {
        instanceName,
        integration: 'WHATSAPP-BAILEYS',
        webhook: webhookConfig(webhookUrl),
      },
    });
    await evo(`/webhook/set/${instanceName}`, {
      method: 'POST',
      body: { webhook: webhookConfig(webhookUrl) },
    });
  }
  await ensureInstance();

  // Verifica estado de conexão atual
  const stateRes = await evo(`/instance/connectionState/${instanceName}`);
  const state = stateRes.json?.instance?.state || stateRes.json?.state;
  if (stateRes.ok && state === 'open') {
    // Já conectado — atualiza banco e retorna status
    await saveInstance(admin, { company_id: profile.company_id, instance_name: instanceName, status: 'connected' });
    return res.status(200).json({ connected: true, instanceName });
  }

  // Salva instância como desconectada (sem resposta da Evolution, não dá para saber: não grava)
  if (statusFromEvolution(stateRes.status, stateRes.json) === 'disconnected') await saveInstance(admin, { company_id: profile.company_id, instance_name: instanceName, status: 'disconnected' });

  // Pega QR code, com auto-recuperação: se a instância não existe (estado
  // corrompido/removida) o connect responde 404/erro — recria e tenta de novo.
  async function fetchQr() {
    const r = await evo(`/instance/connect/${instanceName}`);
    const d = r.json || {};
    const rawQr = d?.base64 ?? d?.code ?? d?.qrcode?.base64 ?? d?.qrcode?.code;
    // Garante string: se a Evolution mudar o formato (ex.: objeto em vez de
    // string), o front quebra ao chamar .startsWith — melhor cair no erro
    // 400 abaixo (com o corpo cru pra debug) do que derrubar a página.
    const qr = typeof rawQr === 'string' ? rawQr : null;
    if (qr) return { qr, recoverable: false, raw: '' };
    if (!r.ok) {
      const recoverable = r.status === 404 || /not found|n[aã]o exist|n[aã]o encontrada|inexistente/i.test(r.text);
      return { qr: null, recoverable, raw: `(${r.status}) ${r.text}` };
    }
    return { qr: null, recoverable: false, raw: `(200) ${r.text}` };
  }

  let attempt = await fetchQr();
  if (!attempt.qr && attempt.recoverable) {
    console.warn('[whatsapp] instância não encontrada no connect — recriando e tentando de novo');
    await ensureInstance();
    attempt = await fetchQr();
  }
  // Troca de número: logo depois do logout a Evolution pode devolver o QR antigo que ficou em
  // memória (ou nenhum). Pede de novo: com a conexão já aberta, vem o QR atual.
  if (req.body?.fresh === true) {
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const again = await fetchQr();
    if (again.qr) attempt = again;
  }

  if (!attempt.qr) {
    return res.status(400).json({ error: `Sem QR na resposta da API: ${attempt.raw || 'resposta vazia'}` });
  }

  return res.status(200).json({ qr: attempt.qr, instanceName });
}

// ─── change-number ──────────────────────────────────────────────────────────
// GET  → { available, last } (a tela só mostra o botão com available)
// POST → desconecta o número atual (logout). O QR do novo vem pelo /connect em seguida.
async function handleChangeNumber(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();
  const who = await resolveUser(req.headers.authorization);
  if (!who) return res.status(401).json({ error: 'Unauthorized' });
  const db = adminClient();
  const { data: prof } = await db.from('user_profiles').select('role').eq('id', who.userId).eq('company_id', who.companyId).maybeSingle();
  if (prof?.role !== 'admin') return res.status(403).json({ error: 'Sem permissão', message: 'Só o admin troca o número.' });
  try {
    if (req.method === 'GET') return res.status(200).json(await numberChangeInfo(db, who.companyId));
    const r = await changeNumber(db, evo, { companyId: who.companyId, instanceName: instanceNameFor(who.companyId), userId: who.userId });
    return res.status(r.status).json(r.body);
  } catch (e) {
    console.error('[number-change] falhou:', e?.message || e);
    return res.status(500).json({ error: 'internal_error', message: 'Erro ao trocar o número. Clique em atualizar para ver a situação.' });
  }
}

// ─── send ───────────────────────────────────────────────────────────────────
async function handleSend(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const who = await resolveUser(req.headers.authorization);
  if (!who) return res.status(401).json({ error: 'Unauthorized' });

  const { to, message, sender = 'human' } = req.body || {};

  const result = await sendMessage({
    companyId: who.companyId,
    to,
    content: message,
    sender,
    actorUserId: sender === 'human' ? who.userId : null,
  });

  if (result.error) {
    return res.status(result.status || 400).json({ error: result.error });
  }
  return res.status(200).json(result);
}

// ─── send-media ─────────────────────────────────────────────────────────────
async function handleSendMedia(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const who = await resolveUser(req.headers.authorization);
  if (!who) return res.status(401).json({ error: 'Unauthorized' });

  const { to, mediaUrl, mediaType, mimeType, fileName, caption, sender = 'human' } = req.body || {};
  if (!mediaUrl || !mediaType) return res.status(400).json({ error: 'Parâmetros incompletos' });

  const result = await sendMessage({
    companyId: who.companyId,
    to,
    content: caption || '',
    sender,
    actorUserId: sender === 'human' ? who.userId : null,
    media: { url: mediaUrl, type: mediaType, mimeType, fileName },
  });

  if (result.error) {
    return res.status(result.status || 400).json({ error: result.error });
  }
  return res.status(200).json(result);
}

// ─── status ─────────────────────────────────────────────────────────────────
async function handleStatus(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    { global: { headers: { Authorization: authHeader } } }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  const { data: profile } = await admin
    .from('user_profiles')
    .select('company_id')
    .eq('id', user.id)
    .single();

  if (!profile?.company_id) return res.status(200).json({ status: 'disconnected' });

  const instanceName = `flowmate-${profile.company_id}`;

  // Último estado gravado (updated_at mantido pelo trigger). Erro de leitura = sem cache.
  const { data: inst } = await admin
    .from('whatsapp_instances')
    .select('status, phone, updated_at')
    .eq('company_id', profile.company_id)
    .maybeSingle();
  let status = inst?.status || 'disconnected';
  const phone = inst?.phone || null;
  const cacheAge = inst?.updated_at ? Date.now() - new Date(inst.updated_at).getTime() : Infinity;

  // Cache quente (<45s): responde na hora sem bater na Evolution. Só para "conectado": quem está
  // esperando o QR precisa ver a conexão assim que ela acontece.
  if (status === 'connected' && cacheAge < 45_000) {
    return res.status(200).json({ status, phone, instanceName });
  }

  // Cache frio: quem manda é a Evolution. Sem resposta dela, fica o último estado conhecido.
  const live = await fetch(`${EVOLUTION_URL}/instance/connectionState/${instanceName}`, {
    headers: { 'apikey': EVOLUTION_KEY },
  }).then(async r => statusFromEvolution(r.status, await r.json().catch(() => null))).catch(() => null);

  // Quem nunca conectou não ganha registro só por abrir a tela. O telefone não entra aqui: quem
  // sabe dele é o evento de conexão.
  if (live === 'connected' || (live && inst)) {
    await saveInstance(admin, { company_id: profile.company_id, instance_name: instanceName, status: live });
  }
  if (live) status = live;

  return res.status(200).json({ status, phone, instanceName });
}

// ─── sync ───────────────────────────────────────────────────────────────────
async function handleSync(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const t0 = Date.now();
  const sid = Math.random().toString(36).slice(2, 6); // rótulo único: syncs concorrentes na mesma instância

  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    { global: { headers: { Authorization: authHeader } } }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  const { data: profile } = await admin
    .from('user_profiles')
    .select('role, company_id')
    .eq('id', user.id)
    .single();

  if (profile?.role !== 'admin') return res.status(403).json({ error: 'Sem permissão' });

  debug(`[sync ${sid}] auth até ${Date.now() - t0}ms`);

  const instanceName = `flowmate-${profile.company_id}`;

  // Auto-heal do webhook: se a instância perdeu a config na reconexão, este
  // re-assert reconfigura — senão as mensagens novas nunca chegam por webhook.
  const webhookUrl = process.env.WEBHOOK_SECRET
    ? `${process.env.APP_URL}/api/whatsapp/webhook?secret=${process.env.WEBHOOK_SECRET}`
    : `${process.env.APP_URL}/api/whatsapp/webhook`;
  await evo(`/webhook/set/${instanceName}`, {
    method: 'POST',
    body: { webhook: webhookConfig(webhookUrl) },
  });

  // Só entra o que é do número atual (a instância guarda também as mensagens do anterior).
  let since, line, lines;
  try {
    lines = await companyLines(admin, profile.company_id);
    // O número conectado não é o da linha ativa (o aviso de conexão se perdeu): abre a dele. De um número
    // já conhecido, só com uma troca registrada e se não for o que acabou de sair: a Evolution pode ainda
    // estar informando o anterior.
    const phone = await currentPhone(admin, evo, profile.company_id, instanceName);
    if (phone && pickActive(lines)?.phone !== phone) {
      const { last } = await numberChangeInfo(admin, profile.company_id);
      const cut = await pendingCut(admin, profile.company_id);
      if (last?.old_phone === phone || (!cut && lines.some(l => l.phone === phone))) {
        return res.status(409).json({ error: 'number_unconfirmed', message: 'O número conectado ainda está sendo confirmado. Tente de novo em alguns minutos.' });
      }
      await connectLine(admin, { companyId: profile.company_id, instanceName, phone, at: cut || new Date() });
      await recordNumberConnected(admin, { companyId: profile.company_id, phone });
      lines = await companyLines(admin, profile.company_id);
    }
    line = pickActive(lines);
    if (!line) return res.status(409).json({ error: 'no_active_line', message: 'Nenhum número conectado para importar.' });
    since = await currentNumberSince(admin, profile.company_id, line);
  } catch (e) {
    console.error('[sync] número atual não identificado; nada importado:', e?.message || e);
    return res.status(503).json({ error: 'sync_unavailable' });
  }

  const chatsRes = await fetch(`${EVOLUTION_URL}/chat/findChats/${instanceName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': EVOLUTION_KEY },
    body: JSON.stringify({}),
  });
  debug(`[sync ${sid}] findChats até ${Date.now() - t0}ms`);

  if (!chatsRes.ok) {
    return res.status(400).json({ error: 'Erro ao buscar chats' });
  }

  const chatList = await chatsRes.json();
  const chats = Array.isArray(chatList) ? chatList : [];

  // 1:1 — inclui @s.whatsapp.net E @lid (novo formato WhatsApp); exclui grupos
  const individualChats = chats
    .filter(c => {
      const jid = c.remoteJid || '';
      return (jid.includes('@s.whatsapp.net') || jid.includes('@lid')) && !jid.includes('@g.us');
    })
    .slice(0, 60);

  // Grupos — descobridos separadamente para registrar em whatsapp_groups
  const groupRows = new Map();
  let groupsSynced = 0;

  const discoveryRes = await fetch(`${EVOLUTION_URL}/group/findGroups/${instanceName}`, {
    method: 'GET',
    headers: { 'apikey': EVOLUTION_KEY },
  }).catch(() => null);
  debug(`[sync ${sid}] findGroups até ${Date.now() - t0}ms`);

  if (discoveryRes?.ok) {
    const groupsData = await discoveryRes.json();
    const groupList = Array.isArray(groupsData) ? groupsData : groupsData?.groups || [];
    for (const g of groupList) {
      const jid = g?.id || g?.jid || g?.remoteJid;
      const name = g?.subject || g?.name || g?.groupName || jid;
      if (!jid || !String(jid).includes('@g.us')) continue;
      groupRows.set(jid, {
        company_id: profile.company_id,
        line_id: line.id,
        instance_name: instanceName,
        jid,
        name,
        description: g?.description || null,
      });
      groupsSynced++;
    }
  }

  // Chats de grupo (histórico)
  const groupChats = chats
    .filter(c => {
      const jid = c.remoteJid || '';
      return jid.includes('@g.us');
    })
    .slice(0, 30);

  // Garante o grupo cadastrado mesmo que findGroups não o tenha retornado. Depois de uma troca de
  // número, não: findChats ainda lista os grupos do número antigo (findGroups é só do atual).
  for (const chat of since ? [] : groupChats) {
    if (!groupRows.has(chat.remoteJid)) {
      groupRows.set(chat.remoteJid, {
        company_id: profile.company_id,
        line_id: line.id,
        instance_name: instanceName,
        jid: chat.remoteJid,
        name: chat.name || chat.pushName || chat.remoteJid,
      });
    }
  }

  if (groupRows.size) {
    const groupList = [...groupRows.values()];
    for (let i = 0; i < groupList.length; i += 500) {
      const { error: gErr } = await admin.from('whatsapp_groups').upsert(groupList.slice(i, i + 500), { onConflict: 'company_id,line_id,jid' });
      if (gErr) console.error('[sync] grupos não gravados:', gErr.message);
    }
  }

  // Busca as mensagens dos chats em PARALELO (concorrência limitada) em vez de
  // um-a-um — 90 chamadas sequenciais à Evolution viravam uma eternidade.
  const CONCURRENCY = 8;
  const MESSAGE_LIMIT = 30;
  // Janela de histórico importada pro Supabase: só os últimos 7 dias. Histórico
  // mais antigo fica na Evolution e é buscado sob demanda (infinite scroll via
  // /api/whatsapp/history) — o Supabase não acumula tudo pra sempre.
  const CUTOFF = Math.floor(Date.now() / 1000) - 7 * 86400;
  const IMPORT_FROM = Math.max(CUTOFF, since || 0);

  function buildRow({ chat, msg, isGroup }) {
    const key = msg.key || {};
    const fromMe = key.fromMe ?? false;
    const messageId = key.id || msg.id;

    const parsed = parseMessage(msg.message);
    const content = parsed.content;

    if (!content) return null;
    // Sem data não dá para saber de qual número é.
    if (since && !msg.messageTimestamp) return null;

    // Usa remoteJidAlt (número real) se disponível, senão usa o jid original
    const displayJid = key.remoteJidAlt || chat.remoteJid;
    const participantJid = isGroup ? (key.participant || null) : null;
    const contactName = isGroup
      ? (msg.pushName || (participantJid ? participantJid.replace(/@.*/, '') : chat.name || displayJid.replace(/@.*/, '')))
      : (msg.pushName || chat.pushName || chat.name || displayJid.replace(/@.*/, ''));
    const timestamp = msg.messageTimestamp || Math.floor(Date.now() / 1000);

    return {
      company_id: profile.company_id,
      line_id: line.id,
      instance_name: instanceName,
      remote_jid: displayJid,
      participant_jid: participantJid,
      from_me: fromMe,
      message_type: parsed.type,
      content,
      file_name: parsed.fileName,
      timestamp,
      contact_name: contactName,
      status: fromMe ? 'sent' : 'received',
      message_id: messageId,
    };
  }

  async function fetchChatMessages(chats, isGroup) {
    const rows = [];
    const queue = [...chats];

    async function worker() {
      while (queue.length) {
        const chat = queue.shift();
        const msgsRes = await evo(`/chat/findMessages/${instanceName}`, {
          method: 'POST',
          body: { where: { key: { remoteJid: chat.remoteJid } }, limit: MESSAGE_LIMIT },
        });
        if (!msgsRes.ok || !msgsRes.json) continue;
        const records = msgsRes.json?.messages?.records || [];
        for (const msg of records) {
          const row = buildRow({ chat, msg, isGroup });
          if (row) rows.push(row);
        }
      }
    }

    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker());
    await Promise.all(workers);
    return rows;
  }

  const [individualRows, groupRowsFromChats] = await Promise.all([
    fetchChatMessages(individualChats, false),
    fetchChatMessages(groupChats, true),
  ]);
  debug(`[sync ${sid}] findMessages até ${Date.now() - t0}ms`);

  const allRows = [...individualRows, ...groupRowsFromChats]
    .filter(r => r.timestamp >= IMPORT_FROM);

  // A lista do Chats sai das conversas: cada telefone importado precisa da sua. Falhou → a mensagem
  // entra assim mesmo e a próxima importação completa.
  let convIds = new Map();
  try { convIds = await ensureConversations(admin, profile.company_id, lines, line, allRows.map(r => r.remote_jid)); }
  catch (e) { console.error('[sync] conversas não criadas:', e?.message || e); }
  for (const r of allRows) r.conversation_id = convIds.get(r.remote_jid) ?? null;

  // Upsert em LOTE (dedup por empresa + message_id — CF-A A2), com chunks de 500 para
  // respeitar o limite de linhas por request do PostgREST.
  for (let i = 0; i < allRows.length; i += 500) {
    const { error: upErr } = await admin.from('whatsapp_messages').upsert(allRows.slice(i, i + 500), {
      onConflict: 'company_id,message_id',
      ignoreDuplicates: true,
    });
    if (upErr?.code === '23505') {
      // A chave GLOBAL antiga em message_id (até o SQL da A2 removê-la) barrou o lote: grava
      // uma a uma e pula só as ocupadas por outra empresa (era o efeito do onConflict antigo).
      let skipped = 0;
      for (const row of allRows.slice(i, i + 500)) {
        const { error: e1 } = await admin.from('whatsapp_messages')
          .upsert(row, { onConflict: 'company_id,message_id', ignoreDuplicates: true });
        if (e1?.code === '23505') skipped++;
        else if (e1) console.error(`[sync] gravação falhou: ${e1.message}`);
      }
      if (skipped) console.error(`[sync] ${skipped} mensagem(ns) com message_id de outra empresa (chave global)`);
    } else if (upErr) console.error(`[sync] upsert falhou (lote ${i / 500 + 1}): ${upErr.message}`);
  }
  debug(`[sync ${sid}] upserts até ${Date.now() - t0}ms`);

  // Prune: regra = SÓ por idade. Apaga mensagens mais velhas que a janela
  // (CUTOFF) + 2 dias de margem; NUNCA apaga por "não veio neste fetch".
  // Só roda se este sync trouxe dados da Evolution: com a Evolution fora do ar ou
  // vazia (ex.: banco dela caiu), o Supabase pode ser a única cópia do histórico.
  // Só da linha ativa e só do período atual dela: o arquivado nunca é apagado aqui. Trocou de número
  // e a linha ainda não tem início (PARTE 2 do SQL das linhas por rodar) → está tudo misturado: não apaga.
  if (since && !line.started_at) {
    debug(`[sync ${sid}] prune ignorado: números ainda não separados`);
  } else if (individualChats.length + groupChats.length > 0) {
    await admin.from('whatsapp_messages')
      .delete()
      .eq('company_id', profile.company_id).eq('line_id', line.id)
      .gte('timestamp', since || 0)
      .lt('timestamp', CUTOFF - 2 * 86400);
  } else {
    console.warn(`[sync ${sid}] prune ignorado: Evolution não devolveu chats`);
  }
  debug(`[sync ${sid}] prune até ${Date.now() - t0}ms`);

  console.log(`[sync] total ${Date.now() - t0}ms (${individualChats.length} chats, ${allRows.length} msgs)`);

  return res.status(200).json({ ok: true, chats: individualChats.length, groups: groupsSynced, imported: allRows.length });
}

// ─── webhook ────────────────────────────────────────────────────────────────
async function handleWebhook(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const expectedSecret = process.env.WEBHOOK_SECRET;
  if (expectedSecret) {
    const provided = req.query?.secret || req.headers['x-webhook-secret'];
    if (provided !== expectedSecret) return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const body = req.body;
    const event = body?.event;
    const instanceName = body?.instance;
    const db = adminClient();

    // O nome da instância É flowmate-{company_id}.
    const companyId = instanceName?.startsWith('flowmate-')
      ? instanceName.slice('flowmate-'.length)
      : null;

    const t0 = Date.now();
    debug(`[webhook] event=${event} instance=${instanceName} company=${companyId ?? '-'}`);

    // CF-A (A1): caixa de entrada durável, só com a chave inbound_inbox ligada na empresa.
    // Grava cru antes de processar; sem gravar → 503 (a Evolution reenvia). Desligada = abaixo.
    if (companyId && (event === 'messages.upsert' || event === 'connection.update')
        && await isFeatureOn(companyId, 'inbound_inbox', db)) {
      const r = await acceptWebhook(db, { companyId, instanceName, event, body });
      if (r.status !== 200) console.warn(`[webhook] inbox ${event} → ${r.status} em ${Date.now() - t0}ms`);
      else debug(`[webhook] inbox ${event} → ${r.status} em ${Date.now() - t0}ms`);
      return res.status(r.status).json(r.body);
    }

    if (event === 'connection.update') {
      await applyConnectionUpdate(db, { companyId, instanceName, body });
      return res.status(200).json({ ok: true });
    }

    if (event === 'messages.upsert') {
      const msgData = body?.data;
      if (!msgData || !companyId) {
        console.warn(`[webhook] messages.upsert sem dados (data=${typeof msgData}, company=${companyId ?? '-'})`);
        return res.status(200).json({ ok: true });
      }

      const messages = Array.isArray(msgData) ? msgData : [msgData];
      debug(`[webhook] messages.upsert n=${messages.length} (${Date.now() - t0}ms até o parser)`);

      for (const msg of messages) {
        await handleIncomingMessageLegacy(db, { companyId, instanceName, msg, sender: body?.sender });
      }

      debug(`[webhook] messages.upsert processadas em ${Date.now() - t0}ms`);
      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(500).json({ error: err.message });
  }
}

// ─── groups ─────────────────────────────────────────────────────────────────
async function handleGroups(req, res) {
  const who = await resolveUser(req.headers.authorization);
  if (!who) return res.status(401).json({ error: 'Unauthorized' });

  const admin = adminClient();

  let line;
  try { line = await activeLine(admin, who.companyId); }
  catch (e) { console.error('[whatsapp/groups] linha não lida:', e?.message || e); return res.status(503).json({ error: 'groups_unavailable' }); }

  if (req.method === 'GET') {
    const { data } = await onLine(admin
      .from('whatsapp_groups')
      .select('*')
      .eq('company_id', who.companyId), line)
      .order('updated_at', { ascending: false });
    return res.status(200).json({ groups: data || [] });
  }

  if (req.method !== 'POST') return res.status(405).end();

  const { name, description, participantIds } = req.body || {};
  if (!name || !Array.isArray(participantIds) || participantIds.length === 0) {
    console.error('[whatsapp/groups] validação falhou — payload recebido:', JSON.stringify(req.body));
    return res.status(400).json({ error: 'Nome e participantes são obrigatórios', received: req.body ?? null });
  }

  const instanceName = instanceNameFor(who.companyId);

  // Telefones dos participantes (só contatos do CRM, company-scoped)
  const { data: contacts } = await admin
    .from('crm_contacts')
    .select('id, phone')
    .eq('company_id', who.companyId)
    .in('id', participantIds);

  const phones = (contacts || [])
    .filter(c => c.phone)
    .map(c => toWhatsAppNumber(c.phone));

  if (phones.length === 0) {
    return res.status(400).json({ error: 'Nenhum participante com telefone encontrado' });
  }

  // Cria o grupo DE VERDADE na Evolution (adiciona os participantes no WhatsApp)
  const evoRes = await evo(`/group/create/${instanceName}`, {
    method: 'POST',
    body: {
      subject: name, // v2 usa "subject" (não "groupName" — v1)
      description: description || undefined,
      participants: phones,
    },
  });

  if (!evoRes.ok) {
    // v2 embrulha o erro de validação em response.message (array) — ex.:
    // {"status":400,"error":"Bad Request","response":{"message":["participants should not be empty"]}}
    const msg = evoRes.json?.response?.message;
    const detail = Array.isArray(msg) ? msg.join('; ') : (msg || evoRes.json?.message || evoRes.json?.error);
    return res.status(502).json({ error: detail || `delivery_failed (${evoRes.status})`, evolution: evoRes.json ?? evoRes.text });
  }

  const evoData = evoRes.json || {};
  const groupJid = evoData?.groupJid || evoData?.jid || evoData?.id || evoData?.groupId;

  if (!groupJid) {
    return res.status(502).json({ error: `Sem groupJid na resposta: ${JSON.stringify(evoData)}` });
  }

  const { data: created } = await admin.from('whatsapp_groups')
    .upsert({
      company_id: who.companyId,
      line_id: lineIdOf(line),
      instance_name: instanceName,
      jid: groupJid,
      name: evoData?.groupName || name,
      description: description || null,
      participant_phones: phones,
      created_by: who.userId,
    }, { onConflict: 'company_id,line_id,jid' })
    .select().single();

  return res.status(200).json({ ok: true, group: created });
}

// ─── media ──────────────────────────────────────────────────────────────────
// Baixa sob demanda uma mídia RECEBIDA: pede o arquivo à Evolution, sobe pro
// Storage (bucket público whatsapp-media) e guarda o media_url na mensagem
// (cache — na próxima vez responde direto). Serve também pro histórico antigo
// (/history), que não tem linha no Supabase: nesse caso só devolve a URL.
const MEDIA_BUCKET = 'whatsapp-media';
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm',
  'application/pdf': 'pdf',
};

function typeFromMime(mime) {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

async function isAdmin(admin, who) {
  const { data, error } = await admin.from('user_profiles').select('role').eq('id', who.userId).eq('company_id', who.companyId).maybeSingle();
  if (error) throw new Error(`user_profiles: ${error.message}`);
  return data?.role === 'admin';
}

async function handleMedia(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const who = await resolveUser(req.headers.authorization);
  if (!who || !who.companyId) return res.status(401).json({ error: 'Unauthorized' });

  const { message_id: messageId } = req.body || {};
  if (!messageId || typeof messageId !== 'string') {
    return res.status(400).json({ error: 'message_id obrigatório' });
  }

  const admin = adminClient();
  const { data: row } = await admin
    .from('whatsapp_messages')
    .select('id, media_url, message_type, line_id')
    .eq('company_id', who.companyId)
    .eq('message_id', messageId)
    .limit(1)
    .maybeSingle();
  // Mídia de número arquivado: só o admin, como as mensagens.
  if (row?.line_id) {
    let denied = true;
    try {
      const line = (await companyLines(admin, who.companyId)).find(l => l.id === row.line_id);
      denied = isArchivedLine(line) && !(await isAdmin(admin, who));
    } catch (e) { console.error('[whatsapp/media] linha não lida:', e?.message || e); }
    if (denied) return res.status(404).json({ error: 'Mídia não encontrada' });
  }

  if (row?.media_url) return res.status(200).json({ url: row.media_url, type: row.message_type });

  const instanceName = instanceNameFor(who.companyId);
  const evoRes = await evo(`/chat/getBase64FromMediaMessage/${instanceName}`, {
    method: 'POST',
    body: { message: { key: { id: messageId } }, convertToMp4: false },
  });
  if (!evoRes.ok) return res.status(502).json({ error: `Evolution: ${evoRes.status}` });

  const base64 = evoRes.json?.base64;
  if (!base64 || typeof base64 !== 'string') {
    return res.status(404).json({ error: 'Mídia indisponível na Evolution' });
  }
  const mime = String(evoRes.json?.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const buffer = Buffer.from(base64.replace(/^data:[^,]+,/, ''), 'base64');
  if (buffer.length > MAX_MEDIA_BYTES) return res.status(413).json({ error: 'Mídia grande demais' });

  const safeId = messageId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const ext = MIME_EXT[mime] || 'bin';
  const path = `${who.companyId}/in/${safeId}.${ext}`;

  const { error: upErr } = await admin.storage.from(MEDIA_BUCKET).upload(path, buffer, {
    contentType: mime,
    upsert: true,
  });
  if (upErr) {
    console.error('[whatsapp/media] upload falhou:', upErr.message);
    return res.status(502).json({ error: 'Falha ao salvar a mídia' });
  }

  const { data: pub } = admin.storage.from(MEDIA_BUCKET).getPublicUrl(path);
  const url = pub?.publicUrl;
  const type = row?.message_type && row.message_type !== 'text' ? row.message_type : typeFromMime(mime);

  if (row?.id) {
    await admin.from('whatsapp_messages')
      .update({ media_url: url, message_type: type })
      .eq('id', row.id);
  }

  return res.status(200).json({ url, type });
}

// ─── history ────────────────────────────────────────────────────────────────
// Histórico antigo sob demanda: busca na Evolution (arquivo completo) COM
// paginação e NÃO persiste no Supabase — usado pelo infinite scroll do Chats.
// A instância guarda as mensagens de todos os números que já passaram por ela, e a Evolution não diz
// de qual são: o corte é pela data. Número atual = desde que ele entrou; line_id de um arquivado (só
// admin) = o período dele.
// beforeTs = a mais antiga já na tela (inclusive: pode haver outra no mesmo segundo; a tela descarta a
// repetida pelo message_id). Vai no filtro da busca (e não só depois dela), então a página
// 1 já é a das anteriores: para continuar, basta mandar o novo beforeTs.
async function handleHistory(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Unauthorized' });

  const who = await resolveUser(authHeader);
  if (!who || !who.companyId) return res.status(401).json({ error: 'Unauthorized' });

  const { jid, page = 1, limit = 30, beforeTs, line_id: lineId } = req.body || {};
  if (!jid || !String(jid).includes('@')) {
    return res.status(400).json({ error: 'jid inválido' });
  }

  const instanceName = instanceNameFor(who.companyId);
  const PAGE = beforeTs ? 1 : Math.max(Number(page) || 1, 1);
  const LIMIT = Math.min(Number(limit) || 30, 100);

  let from = 0, to = Math.floor(Date.now() / 1000) + 86400;
  try {
    const admin = adminClient();
    const lines = await companyLines(admin, who.companyId);
    const line = lineId ? lines.find(l => l.id === lineId) : pickActive(lines);
    if (lineId && (!line || (isArchivedLine(line) && !(await isAdmin(admin, who))))) return res.status(404).json({ error: 'line_not_found' });
    if (isArchivedLine(line)) {
      from = line.started_at ? Math.floor(new Date(line.started_at).getTime() / 1000) : 0;
      to = Math.floor(new Date(line.ended_at).getTime() / 1000);
    } else from = (await currentNumberSince(admin, who.companyId, line)) || 0;
  } catch (e) {
    console.error('[history] período do número não identificado:', e?.message || e);
    return res.status(503).json({ error: 'history_unavailable' });
  }
  if (Number(beforeTs) > 0) to = Math.min(to, Number(beforeTs));
  if (to < from) return res.status(200).json({ messages: [], nextPage: PAGE + 1, pages: 0, total: 0, before: null });

  const resEvo = await evo(`/chat/findMessages/${instanceName}`, {
    method: 'POST',
    body: {
      where: {
        key: { remoteJid: jid },
        messageTimestamp: { gte: new Date(from * 1000).toISOString(), lte: new Date(to * 1000).toISOString() },
      },
      offset: LIMIT,   // na 2.3.7 o tamanho da página é offset
      page: PAGE,
    },
  });

  if (!resEvo.ok) {
    return res.status(502).json({ error: `Evolution: ${resEvo.status}` });
  }
  const envelope = resEvo.json?.messages || resEvo.json;
  const records = (Array.isArray(envelope) ? envelope : envelope?.records) || [];

  // Hora da mais antiga da página, mesmo as que não são exibidas: é de onde a próxima busca continua.
  const times = records.map(r => Number(r.messageTimestamp)).filter(Boolean);
  let before = times.length ? Math.min(...times) : null;
  if (before !== null && before >= Number(beforeTs)) before = Number(beforeTs) - 1;   // página inteira no mesmo segundo: segue adiante

  const messages = records
    .map(r => {
      const key = r.key || {};
      const parsed = parseMessage(r.message);
      const content = parsed.content;
      if (!content) return null;
      return {
        message_id: key.id || r.id,
        remote_jid: key?.remoteJidAlt || jid,
        participant_jid: key?.participant || null,
        from_me: key.fromMe ?? false,
        message_type: parsed.type,
        file_name: parsed.fileName,
        content,
        timestamp: r.messageTimestamp || Math.floor(Date.now() / 1000),
        contact_name: r.pushName || null,
        status: key.fromMe ? 'sent' : 'received',
      };
    })
    .filter(Boolean)
    // Defesa: se a Evolution ignorar o filtro de data, nada de outro número passa.
    .filter(m => m.timestamp >= from && m.timestamp <= to)
    .sort((a, b) => a.timestamp - b.timestamp);

  const currentPage = Number(envelope?.currentPage) || PAGE;
  const pages = Number(envelope?.pages) || null;
  return res.status(200).json({
    messages,
    nextPage: currentPage + 1,
    pages,
    total: envelope?.total ?? records.length,
    before,
  });
}

// ─── jobs (CF-A, A3) ─────────────────────────────────────────────────────────
// Chamado a cada minuto pelo pg_cron (Supabase) com o header x-jobs-secret = JOBS_SECRET.
// Reprocessa eventos de entrada pendentes/com falha. Sem JOBS_SECRET configurado → 503.
async function handleJobs(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const expected = process.env.JOBS_SECRET;
  if (!expected) return res.status(503).json({ error: 'jobs_not_configured' });
  const got = Buffer.from(String(req.headers['x-jobs-secret'] || ''), 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const t0 = Date.now();
  const db = adminClient();
  // Prazo curto: o limite da função no plano da Vercel está "a confirmar" (vercel.json sem maxDuration).
  // Com DATA_RETENTION=on a limpeza da caixa de entrada passa para a retenção (no fim).
  const inbound = await processDueEvents(db, { limit: 50, deadline: t0 + 4_000, cleanup: !retentionOn() });
  // A6: reenvio da fila de envio (só há linhas com a chave send_queue ligada).
  let outbound;
  try { outbound = await retryOutbound(db, { deadline: t0 + 6_000 }); }
  catch (e) { outbound = { error: String(e?.message || e).slice(0, 200) }; }
  // A4: reconciliação das linhas com a chave `reconcile` (nenhuma, enquanto ninguém ligar).
  const reconcile = await runReconcile(db, evo, { deadline: t0 + 8_000 });
  // A5: alertas (linha: empresas com a chave health_alerts; infra: OPS_ALERTS=on).
  let alerts;
  try { alerts = await evaluateAlerts(db, { evoFetch: evo, deadline: t0 + 9_000 }); }
  catch (e) { alerts = { error: String(e?.message || e).slice(0, 200) }; }
  // Retenção (DATA_RETENTION=on): por último, com prazo próprio e curto; sem tempo, fica para a próxima.
  let retention = null;
  if (retentionOn() && Date.now() < t0 + 8_500) {
    try { retention = await runRetention(db, { deadline: Math.min(Date.now() + 1_500, t0 + 9_000) }); }
    catch (e) { retention = { error: String(e?.message || e).slice(0, 200) }; }
  }
  // Camada fria (COLD_ARCHIVE=on; desligada): copia números arquivados há muito tempo, em pedaços.
  let cold = null;
  if (coldOn() && Date.now() < t0 + 8_500) {
    try { cold = await runColdArchive(db, { deadline: Math.min(Date.now() + 1_500, t0 + 9_000) }); }
    catch (e) { cold = { error: String(e?.message || e).slice(0, 200) }; }
  }
  console.log(`[jobs] inbound=${JSON.stringify(inbound)} reconcile=${JSON.stringify(reconcile)} outbound=${JSON.stringify(outbound)} alerts=${JSON.stringify(alerts)}${retention ? ` retention=${JSON.stringify(retention)}` : ''}${cold ? ` cold=${JSON.stringify(cold)}` : ''} em ${Date.now() - t0}ms`);
  return res.status(200).json({ ok: true, inbound, outbound, reconcile, alerts, ...(retention ? { retention } : {}), ...(cold ? { cold } : {}) });
}

// ─── health (CF-A, A5) ───────────────────────────────────────────────────────
// GET ?probe=1 → para o monitor externo, sem login: 200 { ok: true } ou 503 { ok: false,
//   failing: ['database'|'evolution'] }. Nenhum dado da empresa.
// GET (admin logado) → saúde da linha da própria empresa, só com a chave `health` ligada
//   (desligada → 404 feature_off, e a tela esconde a aba).
let probeCache = { at: 0, r: null };
async function handleHealth(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  const db = adminClient();
  if (req.query?.probe === '1') {
    // Sem login: cache de 30 s por instância da função (ninguém martela a Evolution por aqui).
    if (Date.now() - probeCache.at > 30_000) probeCache = { at: Date.now(), r: await probe(db, evo) };
    return res.status(probeCache.r.ok ? 200 : 503).json(probeCache.r);
  }
  const who = await resolveUser(req.headers.authorization);
  if (!who) return res.status(401).json({ error: 'Unauthorized' });
  const { data: prof } = await db.from('user_profiles').select('role').eq('id', who.userId).maybeSingle();
  if (prof?.role !== 'admin') return res.status(403).json({ error: 'Sem permissão' });
  if (!(await isFeatureOn(who.companyId, 'health', db))) return res.status(404).json({ error: 'feature_off' });
  try {
    return res.status(200).json(await lineHealth(db, who.companyId, { evoFetch: evo }));
  } catch (e) {
    console.error('[health] falhou:', e?.message || e);
    return res.status(503).json({ error: 'health_unavailable' });
  }
}

// ─── roteador ───────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  // req.query.path às vezes vem vazio (Vercel entrega o segmento como
  // req.query['...path'] fora de alguns contextos) — mesmo fallback usado
  // em api/v1/[...path].js e api/billing/[...path].js: deriva de req.url.
  const segments = req.query?.path;
  let path = Array.isArray(segments) ? segments.join('/') : (segments || '');
  if (!path) {
    path = (req.url || '').split('?')[0].replace(/^\/(api\/)?whatsapp\//, '').replace(/\/+$/, '');
  }

  const routes = {
    'connect': handleConnect,
    'change-number': handleChangeNumber,
    'send': handleSend,
    'send-media': handleSendMedia,
    'status': handleStatus,
    'sync': handleSync,
    'history': handleHistory,
    'media': handleMedia,
    'webhook': handleWebhook,
    'jobs': handleJobs,
    'health': handleHealth,
    'groups': handleGroups,
    '': handleGroups, // /api/whatsapp → GET lista grupos (fallback amigável)
  };

  const h = routes[path];
  if (!h) return res.status(404).json({ error: 'route_not_found' });
  return h(req, res);
}