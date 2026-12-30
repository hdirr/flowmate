import { adminClient } from '../db.js';
import { V1Error, fail, readPaging, paged, readDate, isUuid, queryParam, isRangeBeyondEnd, readIdempotencyKey, queueFields } from './http.js';
import { MESSAGE_COLS, toMessage } from './messages.js';
import { setConversationState, resumeAutomation } from '../conversations.js';
import { sendMessage } from '../sendMessage.js';
import { labelsEnabled, labelsOfConversations, stateFromLabels, brief } from '../labels.js';
import { automationBlockedByHuman } from '../features.js';
import { companyLines, pickActive, isArchivedLine, onLine } from '../lines.js';

// Tipo e telefone a partir do JID. Grupo = @g.us. @lid (identificador novo do WhatsApp) não é
// telefone. phone só sai para @s.whatsapp.net; o resto (grupo, @lid, formato desconhecido) → null.
function jidInfo(jid) {
  const s = String(jid || '');
  if (s.endsWith('@g.us')) return { type: 'group', phone: null };
  if (s.endsWith('@s.whatsapp.net')) return { type: 'individual', phone: s.slice(0, s.indexOf('@')).replace(/\D/g, '') || null };
  return { type: 'individual', phone: null };
}

export const CONV_COLS = 'id, remote_jid, contact_id, state, state_since, state_by, updated_at, line_id';

// conversations não tem FK para crm_contacts: segunda consulta com os contatos das conversas.
async function loadContacts(admin, companyId, convs) {
  const ids = [...new Set(convs.map(c => c.contact_id).filter(Boolean))];
  const contacts = new Map();
  if (ids.length) {
    const { data: cs, error } = await admin.from('crm_contacts')
      .select('id, name').eq('company_id', companyId).in('id', ids);
    if (error) throw error;
    for (const c of cs || []) contacts.set(c.id, { id: c.id, name: c.name });
  }
  return contacts;
}

// Conversa de um número que a empresa não usa mais: só leitura na API (o envio sairia pelo número novo
// sem o consumidor saber).
export function archivedConversation(res, id) {
  return res.status(409).json({ error: 'conversation_archived', message: 'Esta conversa é de um número anterior da empresa: só leitura. Nada foi feito.', conversation_id: id });
}
export async function isArchivedConversation(admin, companyId, conv) {
  return isArchivedLine((await companyLines(admin, companyId)).find(l => l.id === conv.line_id));
}

// Objeto Conversa do contrato. Em grupo, phone e contact são null e state é informativo. archived =
// de um número anterior (linha encerrada).
function toConversation(c, contacts, archivedIds) {
  const { type, phone } = jidInfo(c.remote_jid);
  return {
    id: c.id,
    type,
    remote_jid: c.remote_jid,
    phone,
    contact_id: c.contact_id,
    state: c.state,
    state_since: c.state_since,
    state_by: c.state_by,
    updated_at: c.updated_at,
    line_id: c.line_id ?? null,
    archived: archivedIds.has(c.line_id),
    contact: type === 'group' ? null : (contacts.get(c.contact_id) || null),
  };
}

// Conversas no formato do contrato; com a chave labels ligada, cada uma ganha labels
// (etiquetas curtas: id, name, color, kind). Desligada = resposta igual à de antes.
export async function toConversationWithLabels(admin, companyId, convs, labelsOn) {
  const [contacts, lines] = await Promise.all([loadContacts(admin, companyId, convs), companyLines(admin, companyId)]);
  const archivedIds = new Set(lines.filter(isArchivedLine).map(l => l.id));
  const labels = labelsOn ? await labelsOfConversations(admin, companyId, convs.map(c => c.id), { raw: true }) : null;
  return convs.map(c => {
    const conv = toConversation(c, contacts, archivedIds);
    if (!labels) return conv;
    const raw = labels.get(c.id) || [];
    // ET-3: state continua na resposta, derivado da etiqueta de sistema (compatibilidade).
    return { ...conv, state: stateFromLabels(raw, conv.state), labels: raw.map(brief) };
  });
}

function readEnum(query, name, allowed) {
  const v = queryParam(query, name);
  if (v === undefined || v === '') return null;
  const s = String(v);
  if (!allowed.includes(s)) throw new V1Error(400, 'invalid_filter', `"${name}" aceita só ${allowed.join(' ou ')}.`);
  return s;
}

// GET /v1/conversations/{id} — uma Conversa + last_message (objeto Mensagem ou null).
// A última mensagem é buscada por company_id + linha + remote_jid (não só conversation_id: mensagens
// antigas podem não ter). O FlowMate guarda só 7 dias, então last_message null é comum.
export async function getConversation(req, res, { companyId, params }) {
  const notFound = () => fail(res, 404, 'conversation_not_found', 'Conversa não encontrada.');
  if (!isUuid(params.id)) return notFound();

  const admin = adminClient();
  try {
    const { data: c, error } = await admin.from('conversations')
      .select(CONV_COLS).eq('company_id', companyId).eq('id', params.id).maybeSingle();
    if (error) throw error;
    if (!c) return notFound();

    const [[conv], last] = await Promise.all([
      toConversationWithLabels(admin, companyId, [c], await labelsEnabled(companyId, admin)),
      onLine(admin.from('whatsapp_messages').select(MESSAGE_COLS)
        .eq('company_id', companyId), c.line_id).eq('remote_jid', c.remote_jid)
        .order('timestamp', { ascending: false, nullsFirst: false })
        .order('id', { ascending: false })
        .limit(1),
    ]);
    if (last.error) throw last.error;

    return res.status(200).json({ ...conv, last_message: toMessage(last.data?.[0]) });
  } catch (e) {
    console.error('[v1] conversation falhou:', e?.message || e);
    return fail(res, 500, 'internal_error', 'Erro ao consultar a conversa.');
  }
}

// GET /v1/conversations/{id}/messages — lista paginada de Mensagem da conversa.
// Busca por company_id + linha + remote_jid da conversa (como o last_message). Query order: desc (padrão,
// mais novas primeiro) ou asc; outro valor → 400 invalid_filter. Só 7 dias de mensagens no banco.
export async function listConversationMessages(req, res, { companyId, params }) {
  const notFound = () => fail(res, 404, 'conversation_not_found', 'Conversa não encontrada.');
  if (!isUuid(params.id)) return notFound();
  const ascending = (readEnum(req.query || {}, 'order', ['desc', 'asc']) || 'desc') === 'asc';
  const page = readPaging(req.query);

  const admin = adminClient();
  try {
    const { data: c, error } = await admin.from('conversations')
      .select('id, remote_jid, line_id').eq('company_id', companyId).eq('id', params.id).maybeSingle();
    if (error) throw error;
    if (!c) return notFound();

    const scope = (q) => onLine(q.eq('company_id', companyId), c.line_id).eq('remote_jid', c.remote_jid);
    const { data, count, error: mErr } = await scope(
      admin.from('whatsapp_messages').select(MESSAGE_COLS, { count: 'exact' })
    )
      .order('timestamp', { ascending, nullsFirst: false })
      .order('id', { ascending })
      .range(page.from, page.to);

    if (isRangeBeyondEnd(mErr)) {
      const { count: total, error: cErr } = await scope(
        admin.from('whatsapp_messages').select('id', { count: 'exact', head: true })
      );
      if (cErr) throw cErr;
      return paged(res, page, [], total);
    }
    if (mErr) throw mErr;
    return paged(res, page, (data || []).map(toMessage), count);
  } catch (e) {
    console.error('[v1] conversation messages falhou:', e?.message || e);
    return fail(res, 500, 'internal_error', 'Erro ao consultar as mensagens.');
  }
}

// PATCH /v1/conversations/{id} — alterna automation ↔ human. Reaproveita setConversationState
// (o mesmo do botão da tela). Grupo não pausa → 422. Mesmo estado → 200 sem mudança.
// Evento conversation.state_changed (P1-W1). automation retoma também a gêmea (P1-E0b).
// Resposta: a Conversa (mesmo formato do GET, sem last_message).
export async function updateConversation(req, res, { companyId, params }) {
  const notFound = () => fail(res, 404, 'conversation_not_found', 'Conversa não encontrada.');
  if (!isUuid(params.id)) return notFound();
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!body) throw new V1Error(400, 'invalid_body', 'Envie um objeto JSON.');
  const state = body.state;
  if (state !== 'automation' && state !== 'human') {
    throw new V1Error(400, 'invalid_state', '"state" aceita só automation ou human.');
  }

  const admin = adminClient();
  try {
    const load = () => admin.from('conversations').select(CONV_COLS)
      .eq('company_id', companyId).eq('id', params.id).maybeSingle();
    let { data: c, error } = await load();
    if (error) throw error;
    if (!c) return notFound();
    if (await isArchivedConversation(admin, companyId, c)) return archivedConversation(res, c.id);
    if (jidInfo(c.remote_jid).type === 'group') {
      return fail(res, 422, 'unsupported_for_group', 'Grupos não alternam entre automação e humano.');
    }
    // actorUserId nulo + source 'api': o evento sai com changed_by: "api" (P1-W1).
    // automation retoma também a gêmea em human (P1-E0b), mesmo com esta já em automation.
    let changed = false;
    if (state === 'automation') {
      changed = (await resumeAutomation(c, companyId, null, 'api', admin)).includes(c.id);
    } else if (c.state !== state) {
      await setConversationState(c.id, state, null, 'api', admin);
      changed = true;
    }
    if (changed) {
      ({ data: c, error } = await load());
      if (error) throw error;
    }
    const [conv] = await toConversationWithLabels(admin, companyId, [c], await labelsEnabled(companyId, admin));
    return res.status(200).json(conv);
  } catch (e) {
    console.error('[v1] update conversation falhou:', e?.message || e);
    return fail(res, 500, 'internal_error', 'Erro ao alterar a conversa.');
  }
}

// POST /v1/conversations/{id}/messages — envia pela conversa (sender = automation), com as
// mesmas regras do POST /v1/messages: 409 conversation_paused se estiver em human (grupo não
// pausa). Chama sendMessage, sem alterá-lo. 200 { ok, message_id, conversation_id }.
export async function sendConversationMessage(req, res, { companyId, params }) {
  const notFound = () => fail(res, 404, 'conversation_not_found', 'Conversa não encontrada.');
  if (!isUuid(params.id)) return notFound();
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!body) throw new V1Error(400, 'invalid_body', 'Envie um objeto JSON.');
  const content = typeof body.content === 'string' && body.content.trim() ? body.content : null;
  const media = body.media && typeof body.media === 'object' && !Array.isArray(body.media) ? body.media : null;
  if (body.media !== undefined && body.media !== null && (!media || typeof media.url !== 'string' || !media.url)) {
    throw new V1Error(400, 'invalid_field', '"media": objeto com url (e type: image, video ou document).');
  }
  if (!content && !media) throw new V1Error(400, 'missing_content', 'Envie "content" ou "media".');

  const admin = adminClient();
  let c, archived;
  try {
    const { data, error } = await admin.from('conversations').select(CONV_COLS)
      .eq('company_id', companyId).eq('id', params.id).maybeSingle();
    if (error) throw error;
    c = data;
    archived = !!c && await isArchivedConversation(admin, companyId, c);
  } catch (e) {
    console.error('[v1] conversation send (leitura) falhou:', e?.message || e);
    return fail(res, 500, 'internal_error', 'Erro ao consultar a conversa.');
  }
  if (!c) return notFound();
  if (archived) return archivedConversation(res, c.id);

  const jid = String(c.remote_jid || '');
  const isGroup = jid.endsWith('@g.us');
  // Só JIDs que o sendMessage sabe entregar. @lid não é telefone. O JID individual já é o
  // número internacional: vai com "+" para o sendMessage não reinterpretá-lo (P1-E0; antes,
  // número estrangeiro de 10–11 dígitos ganharia 55, e a rota recusava com 422).
  if (!isGroup && !/^\d+@s\.whatsapp\.net$/.test(jid)) {
    return fail(res, 422, 'unsupported_jid', 'Esta conversa não aceita envio pela API (JID não suportado).');
  }
  // Pausa checada aqui também (antes do sendMessage), para nunca chegar perto da Evolution.
  // ET-3: com a chave labels ligada, só com a trava opcional block_api_send_on_human.
  if (!isGroup && c.state === 'human' && await automationBlockedByHuman(companyId, admin)) {
    return res.status(409).json({ error: 'conversation_paused', message: 'A conversa está com um humano. Nada foi enviado.', conversation_id: c.id });
  }

  const to = isGroup ? jid : `+${jid.replace(/@.*/, '')}`;
  const idempotencyKey = readIdempotencyKey(req);  // CF-A · A6 (validada no sendMessage, só com a fila)
  const result = await sendMessage({ companyId, to, content, media, sender: 'automation', idempotencyKey });
  if (result.error) {
    const status = result.status || 400;
    return res.status(status).json({
      error: result.error,
      message: result.message || (status === 409 ? 'A conversa está com um humano. Nada foi enviado.' : 'Não foi possível enviar.'),
      conversation_id: result.conversationId || c.id,
      ...queueFields(result),
    });
  }
  return res.status(result.queued ? 202 : 200).json({ ok: true, message_id: result.messageId ?? null, conversation_id: result.conversationId, ...queueFields(result) });
}

// GET /v1/conversations — lista paginada de Conversa do número atual. Filtros: state, type, contactId,
// updatedAfter/Before; archived=true traz as dos números anteriores (no lugar das atuais). Ordem updated_at desc (nulos no fim), id desc.
// Atenção: conversations.updated_at não tem gatilho — é a última mudança de ESTADO, não a
// última mensagem (registrado no contrato).
export async function listConversations(req, res, { companyId }) {
  const q = req.query || {};
  const page = readPaging(q);
  const contactId = queryParam(q, 'contactId');
  if (contactId !== undefined && contactId !== '' && !isUuid(String(contactId))) {
    throw new V1Error(400, 'invalid_filter', '"contactId" precisa ser um UUID.');
  }
  const f = {
    state: readEnum(q, 'state', ['automation', 'human']),
    type: readEnum(q, 'type', ['individual', 'group']),
    contactId: contactId ? String(contactId) : null,
    updatedAfter: readDate(q, 'updatedAfter'),
    updatedBefore: readDate(q, 'updatedBefore'),
    archived: readEnum(q, 'archived', ['true', 'false']) === 'true',
  };

  const admin = adminClient();
  let active, archivedIds;
  const applyFilters = (query) => {
    query = query.eq('company_id', companyId);
    query = f.archived ? query.in('line_id', archivedIds) : onLine(query, active);
    if (f.state) query = query.eq('state', f.state);
    if (f.type === 'group') query = query.like('remote_jid', '%@g.us');
    if (f.type === 'individual') query = query.not('remote_jid', 'like', '%@g.us');
    if (f.contactId) query = query.eq('contact_id', f.contactId);
    if (f.updatedAfter) query = query.gte('updated_at', f.updatedAfter);
    if (f.updatedBefore) query = query.lte('updated_at', f.updatedBefore);
    return query;
  };

  try {
    const lines = await companyLines(admin, companyId);
    active = pickActive(lines);
    archivedIds = lines.filter(isArchivedLine).map(l => l.id);
    if (f.archived && !archivedIds.length) return paged(res, page, [], 0);
    const { data, count, error } = await applyFilters(
      admin.from('conversations').select(CONV_COLS, { count: 'exact' })
    )
      .order('updated_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false })
      .range(page.from, page.to);

    if (isRangeBeyondEnd(error)) {
      const { count: total, error: cErr } = await applyFilters(
        admin.from('conversations').select('id', { count: 'exact', head: true })
      );
      if (cErr) throw cErr;
      return paged(res, page, [], total);
    }
    if (error) throw error;

    const items = await toConversationWithLabels(admin, companyId, data || [], await labelsEnabled(companyId, admin));
    return paged(res, page, items, count);
  } catch (e) {
    console.error('[v1] conversations falhou:', e?.message || e);
    return fail(res, 500, 'internal_error', 'Erro ao consultar as conversas.');
  }
}
