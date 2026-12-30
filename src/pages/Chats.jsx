import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { db } from '../lib/store';
import { auth } from '../lib/auth';
import { Send, Search, MessageCircle, Wifi, WifiOff, Loader2, RefreshCw, Paperclip, FileText, X, UserCog, Bot, Users, UsersRound, Plus, Mic, Film, Archive, Image as ImageIcon } from 'lucide-react';
import ContactPanel from '../components/ContactPanel';
import LabelChips, { LabelChip, pickLabels } from '../components/LabelChips';
import { labelsApi } from '../lib/labels';
import { chatList } from '../lib/lines';
import { toWhatsAppNumber, twinJid } from '../../api/_lib/phone.js';

function timeLabel(ts) {
  const d = ts > 1e10 ? new Date(ts) : new Date(ts * 1000);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000) return 'agora';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}min`;
  if (diff < 86400000) return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function normalizePhone(jid) {
  return String(jid || '').replace(/@.*/, '').replace(/\D/g, '');
}

// toWhatsAppNumber (regra única com o servidor) vem de api/_lib/phone.js. O selected.phone de
// conversa 1:1 já está normalizado: vai ao servidor com "+" para não ser normalizado de novo
// (normalizar duas vezes mudaria um "+7 9xx…" para 55…).
const intl = phone => `+${phone}`;

// Dois telefones representam o mesmo contato? Compara pelos últimos 8 dígitos
function samePhone(a, b) {
  const da = a.replace(/\D/g, '');
  const db = b.replace(/\D/g, '');
  if (!da || !db) return false;
  return da.endsWith(db) || db.endsWith(da) || da.slice(-8) === db.slice(-8);
}

// Conversas do servidor → itens da lista, um por CONTATO do CRM: junta a gêmea (com/sem o 9º dígito).
// Contato que a pessoa não enxerga (ou que não está no CRM) não aparece.
function byContact(rows, contacts) {
  const byId = new Map(contacts.map(c => [c.id, c]));
  const map = new Map();
  for (const c of rows) {
    if (String(c.remote_jid).endsWith('@g.us')) continue;
    const contact = byId.get(c.contact_id);
    if (!contact?.phone) continue;
    const at = Date.parse(c.last_message_at) / 1000;
    const item = map.get(contact.id);
    if (!item) {
      map.set(contact.id, {
        key: contact.id, jid: c.remote_jid, jids: [c.remote_jid], phone: toWhatsAppNumber(contact.phone),
        name: contact.name, contact, isGroup: false, last: c.last, lastAt: at,
      });
      continue;
    }
    item.jids.push(c.remote_jid);
    if (at > item.lastAt) Object.assign(item, { jid: c.remote_jid, last: c.last, lastAt: at });
  }
  return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

// Grupos do número. Sem mensagem também aparecem (com preview vazio), para você conseguir criá-los e
// encontrá-los aqui.
function byGroup(rows, groups) {
  const conv = new Map(rows.map(c => [c.remote_jid, c]));
  return groups.map(g => {
    const c = conv.get(g.jid);
    return {
      key: g.jid, jid: g.jid, jids: [g.jid], phone: g.jid, name: g.name, contact: null, isGroup: true, group: g,
      last: c?.last || null, lastAt: c ? Date.parse(c.last_message_at) / 1000 : 0,
    };
  }).sort((a, b) => b.lastAt - a.lastAt);
}

// Todos os JIDs de uma conversa da lista: os que o servidor conhece + o do telefone e a gêmea dele.
function jidsOf(conv) {
  if (!conv) return [];
  if (conv.isGroup) return [conv.jid];
  const own = `${conv.phone}@s.whatsapp.net`;
  return [...new Set([conv.jid, ...(conv.jids || []), own, twinJid(own)].filter(Boolean))];
}

// Mensagens novas → a última de cada conversa da lista.
function withLast(rows, fresh) {
  const newest = new Map();
  for (const m of fresh) if (!newest.has(m.remote_jid) || newest.get(m.remote_jid).timestamp <= m.timestamp) newest.set(m.remote_jid, m);
  return rows.map(c => {
    const m = newest.get(c.remote_jid);
    return m && m.timestamp >= Date.parse(c.last_message_at) / 1000 ? { ...c, last: m, last_message_at: new Date(m.timestamp * 1000).toISOString() } : c;
  });
}

const lineLabel = l => `Número anterior · ${l.phone_end ? `final ${l.phone_end}` : 'não identificado'} · até ${new Date(l.ended_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}`;

// Lista unificada (Todas): conversas 1:1 + grupos, ordenada pela última mensagem.
function mergedConvs(conversations, groupConvs) {
  return [...conversations, ...groupConvs].sort((a, b) => b.lastAt - a.lastAt);
}

function GroupAvatar({ name, isGroup, className = '' }) {
  return (
    <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${isGroup ? 'bg-indigo-100' : 'bg-green-100'} ${className}`}>
      {isGroup
        ? <UsersRound className="w-5 h-5 text-indigo-500" />
        : <span className="text-sm font-bold text-green-600">{String(name || '?')[0].toUpperCase()}</span>}
    </div>
  );
}

// Mensagens guardadas da conversa aberta (o FlowMate guarda ~7 dias). As mais antigas vêm da Evolution
// ao rolar para cima.
const OPEN_LIMIT = 200;
async function fetchOpenMessages(lineId, jids) {
  const { data, error } = await supabase
    .from('whatsapp_messages')
    .select('*')
    .eq('line_id', lineId)
    .in('remote_jid', jids)
    .order('timestamp', { ascending: false })
    .order('id', { ascending: false })
    .limit(OPEN_LIMIT);
  if (error) throw new Error(error.message);
  return (data || []).reverse();
}

const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'];
const MEDIA_LABEL = { media: 'mídia', image: 'imagem', sticker: 'sticker', video: 'vídeo', audio: 'áudio', document: 'documento' };
const MEDIA_ICON = { image: ImageIcon, sticker: ImageIcon, video: Film, audio: Mic, document: FileText };
const mediaCache = new Map(); // message_id → { url, type } (evita rebaixar ao re-renderizar)

// Mídia de uma mensagem. Já tem media_url (enviada por nós / já baixada) → mostra.
// Senão baixa sob demanda via /api/whatsapp/media: imagem e sticker sozinhos ao
// entrar na tela; áudio, vídeo e documento só quando a pessoa clica.
function MediaAttachment({ msg }) {
  const known = msg.media_url
    ? { url: msg.media_url, type: msg.message_type }
    : mediaCache.get(msg.message_id) || null;
  const [media, setMedia] = useState(known);
  const [state, setState] = useState('idle'); // idle | loading | error
  const boxRef = useRef(null);
  const declared = MEDIA_TYPES.includes(msg.message_type) ? msg.message_type : 'media'; // 'media' = tipo ainda desconhecido (mensagens antigas)

  const load = useCallback(async () => {
    if (!msg.message_id) { setState('error'); return; }
    setState('loading');
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ message_id: msg.message_id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) throw new Error(data.error || 'falha');
      const m = { url: data.url, type: MEDIA_TYPES.includes(data.type) ? data.type : declared };
      mediaCache.set(msg.message_id, m);
      setMedia(m);
      setState('idle');
    } catch {
      setState('error');
    }
  }, [msg.message_id, declared]);

  const autoLoad = !media && (declared === 'image' || declared === 'sticker');
  useEffect(() => {
    if (!autoLoad || !boxRef.current) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) { io.disconnect(); load(); }
    }, { rootMargin: '200px' });
    io.observe(boxRef.current);
    return () => io.disconnect();
  }, [autoLoad, load]);

  if (media) {
    const t = MEDIA_TYPES.includes(media.type) ? media.type : declared;
    if (t === 'image' || t === 'sticker') {
      return (
        <a href={media.url} target="_blank" rel="noreferrer">
          <img src={media.url} alt={MEDIA_LABEL[t]}
            className={`rounded-lg max-w-full mb-1 object-cover ${t === 'sticker' ? 'max-h-32' : 'max-h-64'}`} />
        </a>
      );
    }
    if (t === 'video') return <video src={media.url} controls className="rounded-lg max-w-full mb-1 max-h-64" />;
    if (t === 'audio') return <audio src={media.url} controls className="mb-1 max-w-full" />;
    return (
      <a href={media.url} target="_blank" rel="noreferrer"
        className={`flex items-center gap-2 mb-1 rounded-lg px-2 py-1.5 ${msg.from_me ? 'bg-green-600/40' : 'bg-gray-100'}`}>
        <FileText className="w-4 h-4 shrink-0" />
        <span className="truncate underline">{msg.file_name || 'Documento'}</span>
      </a>
    );
  }

  const Icon = MEDIA_ICON[declared] || FileText;
  return (
    <button ref={boxRef} type="button" onClick={load} disabled={state === 'loading'}
      className={`flex items-center gap-2 mb-1 rounded-lg px-3 py-2 text-xs w-full disabled:opacity-60
        ${msg.from_me ? 'bg-green-600/40' : 'bg-gray-100 text-gray-600'}`}>
      {state === 'loading' ? <Loader2 className="w-4 h-4 animate-spin shrink-0" /> : <Icon className="w-4 h-4 shrink-0" />}
      <span className="truncate">
        {state === 'loading' ? 'Carregando...'
          : state === 'error' ? `Não foi possível carregar — tentar de novo`
          : `Carregar ${MEDIA_LABEL[declared]}`}
      </span>
    </button>
  );
}

export default function Chats() {
  const [searchParams] = useSearchParams();
  const autoSelectedRef = useRef(null);
  const autoSyncedRef = useRef(false);
  const [instance, setInstance] = useState(null);
  const [loadingInstance, setLoadingInstance] = useState(true);
  const [messages, setMessages] = useState([]);   // só as da conversa aberta
  const [contacts, setContacts] = useState([]);
  const [list, setList] = useState(null);         // resposta do servidor para o número escolhido
  const [listError, setListError] = useState(false);
  const [viewLine, setViewLine] = useState('');   // '' = número atual; id = número anterior (só admin)
  const conversations = useMemo(() => byContact(list?.conversations || [], contacts), [list, contacts]);
  const groupConvs = useMemo(() => byGroup(list?.conversations || [], list?.groups || []), [list]);
  const archived = !!viewLine;                    // número anterior: só leitura
  const [filter, setFilter] = useState('all'); // all | chats | groups
  const [selected, setSelected] = useState(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [editContact, setEditContact] = useState(null);
  const [convState, setConvState] = useState(null);   // { state, state_since, state_by }
  const [resuming, setResuming] = useState(false);
  // Etiquetas (chave labels). labels null = chave desligada: a tela fica como antes.
  const [labels, setLabels] = useState(null);
  const [labelMap, setLabelMap] = useState({ contacts: {}, conversations: {} });
  const [labelFilter, setLabelFilter] = useState('');
  const [labelsCanManage, setLabelsCanManage] = useState(false);
  const [search, setSearch] = useState('');
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupDesc, setGroupDesc] = useState('');
  const [groupSearch, setGroupSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [creating, setCreating] = useState(false);
  const [groupError, setGroupError] = useState('');
  const bottomRef = useRef(null);
  const fileInputRef = useRef(null);
  const messagesRef = useRef([]);
  const scrolledForRef = useRef({ jid: null, lastId: null });
  const atBottomRef = useRef(true);          // a pessoa está no fim da conversa aberta?
  const lastSeenAtRef = useRef(null);        // created_at mais novo já carregado (cursor do polling)
  const contactsRef = useRef([]);
  const listRef = useRef(null);
  const listOkRef = useRef(true);
  const lastListAtRef = useRef(0);
  const viewLineRef = useRef('');
  const archivedLinesRef = useRef([]);       // opções do seletor enquanto a outra lista carrega
  const lineIdRef = useRef(undefined);       // número cujos dados estão na tela (undefined = nenhum ainda)
  const seenRef = useRef(new Set());         // ids já recebidos pelo polling
  const selectedRef = useRef(null);
  const messagesBoxRef = useRef(null);
  const loadAllRef = useRef(null);
  const lastNewAtRef = useRef(Date.now());   // última vez que chegou msg via polling
  const lastSyncRef = useRef(0);             // sela o ritmo do sync de auto-recuperação
  const [historyByJid, setHistoryByJid] = useState({}); // histórico antigo (Evolution), não persistido
  const historyByJidRef = useRef({});
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const pendingScrollFixRef = useRef(null);
  const canSend = auth.can('chats', 'send');

  // Mantém refs sincronizados pro polling ler valores atuais sem recriar o intervalo
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { contactsRef.current = contacts; }, [contacts]);
  useEffect(() => { listRef.current = list; }, [list]);
  useEffect(() => { listOkRef.current = !listError; }, [listError]);
  useEffect(() => { historyByJidRef.current = historyByJid; }, [historyByJid]);
  useEffect(() => { selectedRef.current = selected; }, [selected]);

  // Preserva a posição do scroll ao anexar mensagens antigas (o conteúdo
  // cresce pra cima; somar o delta mantém o ponto de leitura no lugar).
  useEffect(() => {
    if (pendingScrollFixRef.current == null) return;
    const box = messagesBoxRef.current;
    if (!box) return;
    box.scrollTop += box.scrollHeight - pendingScrollFixRef.current;
    pendingScrollFixRef.current = null;
  }, [historyByJid]);

  const loadInstance = useCallback(async () => {
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    const res = await fetch('/api/whatsapp/status', {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (res.ok) {
      const data = await res.json();
      setInstance(data.status === 'connected' ? data : null);
    } else {
      setInstance(null);
    }
    setLoadingInstance(false);
  }, []);

  // Lista do número escolhido, pelo servidor. A resposta de uma escolha que já mudou é descartada.
  const loadList = useCallback(async () => {
    const asked = viewLineRef.current;
    lastListAtRef.current = Date.now();
    try {
      const data = await chatList(asked);
      if (viewLineRef.current !== asked) return null;
      // Outro número (escolhido no filtro, ou trocado com a tela aberta): recomeça do zero.
      if (lineIdRef.current !== data.line_id) {
        const swapped = lineIdRef.current !== undefined;
        lineIdRef.current = data.line_id;
        lastSeenAtRef.current = data.as_of;
        seenRef.current = new Set();
        lastNewAtRef.current = Date.now();
        if (swapped) { setSelected(null); setMessages([]); setHistoryByJid({}); }
      }
      archivedLinesRef.current = data.lines.archived;
      setList(data);
      setListError(false);
      return data;
    } catch (e) {
      console.error('[chats] falha ao carregar a lista:', e.message);
      if (viewLineRef.current === asked) setListError(true);
      return null;
    }
  }, []);

  const loadOpen = useCallback(async () => {
    const sel = selectedRef.current, lineId = lineIdRef.current;
    if (!sel || !lineId) return;
    try {
      const rows = await fetchOpenMessages(lineId, jidsOf(sel));
      if (selectedRef.current?.key !== sel.key || lineIdRef.current !== lineId) return; // já trocou de conversa
      // O polling pode ter mostrado uma mensagem mais nova que esta leitura: junta, não troca.
      const have = new Set(rows.map(m => m.id));
      const join = prev => [...rows, ...prev.filter(m => !have.has(m.id))];
      messagesRef.current = join(messagesRef.current);
      setMessages(join);
      // Nada guardado (ex.: veio do CRM via ?phone=) → histórico direto da Evolution, senão ficaria em
      // branco até existir mensagem nova.
      if (!messagesRef.current.length && !historyByJidRef.current[sel.jid]) loadOlder(sel.jid);
    } catch (e) { console.error('[chats] falha ao carregar mensagens:', e.message); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadAll = useCallback(async () => {
    const [crm, data] = await Promise.all([db.contacts.list(), loadList(), loadOpen()]);
    setContacts(crm || []);
    return data;
  }, [loadList, loadOpen]);
  useEffect(() => { loadAllRef.current = loadAll; }, [loadAll]);

  useEffect(() => {
    if (!instance) return;
    loadAll().then(data => {
      // Conectada e nenhuma mensagem no banco → importa o histórico automaticamente uma vez (em vez
      // de obrigar o usuário a achar o botão).
      if (data?.empty && !data.archived && !autoSyncedRef.current) {
        autoSyncedRef.current = true;
        syncMessages(false);   // sem clique: sem aviso na tela
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, viewLine, loadAll]);

  function chooseLine(id) {
    if (id === viewLine) return;
    viewLineRef.current = id;
    lineIdRef.current = undefined;
    setViewLine(id); setList(null); setListError(false); setSelected(null); setMessages([]); setHistoryByJid({}); setLabelFilter('');
  }

  // ─── Estado da conversa (automação | humano) — só vale em 1:1 ───
  const loadConvState = useCallback(async (phone) => {
    if (!phone) return;
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    const res = await fetch(`/api/conversations/state?to=${encodeURIComponent(intl(phone))}`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (res.ok) setConvState(await res.json());
  }, []);

  const loadLabels = useCallback(async () => {
    try {
      const list = await labelsApi.list();
      if (!list) { setLabels(null); return; }
      const map = await labelsApi.map();
      setLabels(list.labels);
      setLabelsCanManage(!!list.can_manage);
      setLabelMap({ contacts: map.contacts || {}, conversations: map.conversations || {} });
    } catch { /* mantém o último */ }
  }, []);
  useEffect(() => {
    loadLabels();
    // Etiquetas mudam também pelo celular (Atendimento humano), pela API e pelo n8n.
    const t = setInterval(loadLabels, 20000);
    window.addEventListener('flowmate:labels', loadLabels);
    return () => { clearInterval(t); window.removeEventListener('flowmate:labels', loadLabels); };
  }, [loadLabels]);

  useEffect(() => { loadInstance(); }, [loadInstance]);

  // Abre a conversa automaticamente quando chega via ?phone= (Contatos/Pipeline)
  useEffect(() => {
    const phoneParam = searchParams.get('phone');
    if (!phoneParam || !instance || !list || viewLine) return;
    if (autoSelectedRef.current === phoneParam) return; // já tratou esse phone

    // 1) Tenta achar conversa existente
    const existing = conversations.find(c => samePhone(c.phone, phoneParam));
    if (existing) {
      autoSelectedRef.current = phoneParam;
      setSelected(existing);
      return;
    }

    // 2) Sem histórico ainda — cria conversa vazia a partir do contato do CRM
    const contact = contacts.find(c => c.phone && samePhone(c.phone, phoneParam));
    if (contact) {
      autoSelectedRef.current = phoneParam;
      const waNumber = toWhatsAppNumber(contact.phone);
      setSelected({
        key: contact.id,
        jid: `${waNumber}@s.whatsapp.net`,
        phone: waNumber,
        name: contact.name,
        contact,
        isGroup: false,
        last: null,
      });
    }
  }, [searchParams, instance, list, viewLine, conversations, contacts]);

  // Abrir uma conversa carrega só as mensagens dela.
  useEffect(() => {
    messagesRef.current = [];
    setMessages([]);
    selectedRef.current = selected;
    loadOpen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.key]);

  // Polling incremental — busca só mensagens novas do número atual, pausa quando a aba não está
  // visível, e faz refresh imediato ao voltar o foco. Número anterior não recebe nada: não consulta.
  useEffect(() => {
    if (!instance || viewLine) return;

    async function pollNew() {
      if (document.hidden) return;
      // A lista inteira de novo a cada minuto: pega troca de número e o que mudou em outro lugar.
      // Se a última falhou, em 10 s.
      if (Date.now() - lastListAtRef.current > (listOkRef.current ? 60_000 : 10_000)) loadList();
      const lineId = lineIdRef.current;
      if (!lineId) return;
      // Cursor = hora de GRAVAÇÃO (o id é UUID, não serve de ordem; o relógio do WhatsApp repete
      // no mesmo segundo). Logo depois de chegar algo, volta 10 s: duas gravações simultâneas
      // podem aparecer fora de ordem. As repetidas saem no filtro por id.
      // Sem sobreposição vai o texto original: Date corta os microssegundos, e o último lote
      // importado (todo com a mesma hora) voltaria inteiro a cada 3 s.
      const cursor = lastSeenAtRef.current;
      const after = cursor && Date.now() - lastNewAtRef.current < 15_000
        ? new Date(new Date(cursor).getTime() - 10_000).toISOString() : cursor;
      let query = supabase
        .from('whatsapp_messages')
        .select('*')
        .eq('line_id', lineId)
        // só para usar o índice (linha + data); mais atrasada que isso entra ao reabrir a tela
        .gte('timestamp', Math.floor(Date.now() / 1000) - 3 * 86400)
        .order('created_at', { ascending: true });
      if (after) query = query.gt('created_at', after);
      const { data, error } = await query;
      // Falha de leitura não é silêncio: não conta para a importação automática.
      if (error) { console.error('[chats] falha ao buscar novidades:', error.message || error); return; }
      if (lineIdRef.current !== lineId) return;
      const fresh = (data || []).filter(m => !seenRef.current.has(m.id));
      if (fresh.length) {
        for (const m of fresh) seenRef.current.add(m.id);
        lastNewAtRef.current = Date.now();
        lastSeenAtRef.current = fresh.reduce((m, x) => (x.created_at > m ? x.created_at : m), lastSeenAtRef.current || '');
        const open = new Set(jidsOf(selectedRef.current));
        const mine = fresh.filter(m => open.has(m.remote_jid));
        if (mine.length) setMessages(prev => {
          const have = new Set(prev.map(m => m.id));
          return [...prev, ...mine.filter(m => !have.has(m.id))];
        });
        // Conversa que já está na lista: atualiza aqui mesmo. Nova, de um contato do CRM: pede a lista.
        const known = new Set((listRef.current?.conversations || []).map(c => c.remote_jid));
        setList(prev => prev && { ...prev, conversations: withLast(prev.conversations, fresh) });
        if (fresh.some(m => !known.has(m.remote_jid) && (m.remote_jid.endsWith('@g.us')
          ? listRef.current?.groups.some(g => g.jid === m.remote_jid)
          : contactsRef.current.some(c => c.phone && samePhone(c.phone, normalizePhone(m.remote_jid)))))) loadList();
      } else if (Date.now() - lastNewAtRef.current > 5 * 60 * 1000 && Date.now() - lastSyncRef.current > 10 * 60 * 1000) {
        // Auto-recuperação: webhook pode ter parado (mensagens chegam no celular
        // mas não no app). Se ficou mudo 5min, roda um sync silencioso que
        // re-afirma o webhook na Evolution e puxa a janela de novo.
        lastSyncRef.current = Date.now();
        runSyncCore();
      }
    }

    const interval = setInterval(pollNew, 3000);
    const onVisible = () => { if (!document.hidden) pollNew(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [instance, viewLine, loadList]);

  // Ao abrir a conversa, vai para o fim. Depois, só com mensagem nova DELA e se a pessoa já estava no
  // fim (ou se foi a própria empresa que enviou): quem está lendo o histórico não sai do lugar.
  useEffect(() => {
    if (!selected) return;
    const last = messages.reduce((l, m) => (!l || m.timestamp >= l.timestamp ? m : l), null);
    const opened = scrolledForRef.current.jid !== selected.key;
    const isNew = last && last.id !== scrolledForRef.current.lastId;
    scrolledForRef.current = { jid: selected.key, lastId: last?.id ?? null };
    if (opened) atBottomRef.current = true;
    if (opened || (isNew && (atBottomRef.current || last.from_me))) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [selected, messages]);

  // Ao abrir uma conversa, busca o estado; o polling mantém em dia
  // (o dono pode ter respondido pelo celular). Grupos não têm estado.
  useEffect(() => {
    // Zera ao trocar de conversa: se a 1ª leitura falhar, não sobra o badge do contato anterior.
    setConvState(null);
    if (!selected?.phone || selected?.isGroup || archived) return;
    loadConvState(selected.phone);
    const t = setInterval(() => { if (!document.hidden) loadConvState(selected.phone); }, 10000);
    return () => clearInterval(t);
  }, [selected?.phone, selected?.isGroup, archived, loadConvState]);

  // CF-A · A6: envios da fila ainda não entregues (pendente / falhou) da conversa aberta, nas
  // últimas 24 h. Leitura pela RLS (só a própria empresa). O envio pela tela grava o JID do
  // número normalizado, que pode ser diferente do JID da conversa (gêmea): busca os dois.
  const [outboxIssues, setOutboxIssues] = useState([]);
  useEffect(() => {
    setOutboxIssues([]);
    if (!selected?.jid || archived) return;
    const jids = [...new Set([selected.jid, !selected.isGroup && selected.phone ? `${selected.phone}@s.whatsapp.net` : null].filter(Boolean))];
    let alive = true;
    async function loadOutbox() {
      const since = new Date(Date.now() - 86400000).toISOString();
      const { data, error } = await supabase.from('outbound_messages')
        .select('id, status, content, last_error, created_at')
        .in('remote_jid', jids).in('status', ['sending', 'pending', 'failed', 'dead'])
        .gte('created_at', since).order('created_at', { ascending: true }).limit(10);
      if (alive && !error) setOutboxIssues(data || []);
    }
    loadOutbox();
    const t = setInterval(() => { if (!document.hidden) loadOutbox(); }, 10000);
    return () => { alive = false; clearInterval(t); };
  }, [selected?.jid, selected?.phone, selected?.isGroup, archived]);

  async function syncMessages(warn = true) {
    setSyncing(true);
    try {
      const error = await runSyncCore();
      if (error && warn) alert(error);
    } finally { setSyncing(false); }
  }

  async function runSyncCore() {
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    const res = await fetch('/api/whatsapp/sync', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
    });
    lastNewAtRef.current = Date.now();
    await loadAllRef.current();
    if (res.ok) return null;
    const body = await res.json().catch(() => ({}));
    return body.message || 'Não foi possível importar as conversas agora. Tente de novo em alguns minutos.';
  }

  // Busca mensagens ANTIGAS na Evolution (arquivo completo) com paginação e
  // guarda em memória — nunca persiste no Supabase. Usado pelo infinite scroll.
  const loadOlder = useCallback(async (jid, tries = 0) => {
    const sel = selectedRef.current;
    if (!sel || sel.jid !== jid || loadingOlderRef.current) return;
    const meta = historyByJidRef.current[jid];
    if (meta?.done) return;

    // Menor timestamp exibido hoje (janela + já carregado) → só busca mais antigas
    const displayed = [
      ...(meta?.messages || []),
      ...messagesRef.current,
    ];
    const beforeTs = displayed.length
      ? displayed.reduce((min, m) => Math.min(min, m.timestamp), Infinity)
      : undefined;
    // Continua de onde a última página parou, mesmo que ela não tivesse nada para exibir.
    const from = meta?.before ? Math.min(meta.before, beforeTs ?? Infinity) : beforeTs;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    const lineId = lineIdRef.current;
    const prevHeight = messagesBoxRef.current?.scrollHeight || 0;
    let again = false;
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          jid,
          limit: 30,
          ...(from !== undefined ? { beforeTs: from } : {}),
          ...(viewLineRef.current ? { line_id: viewLineRef.current } : {}),
        }),
      });
      if (res.ok) {
        const data = await res.json();
        // A borda da página pode repetir o que já está na tela (mesmo segundo).
        const shown = new Set(displayed.map(m => m.message_id).filter(Boolean));
        const incoming = (data.messages || []).filter(m => !shown.has(m.message_id));
        if (lineIdRef.current !== lineId) return; // trocou de número enquanto buscava
        const next = {
          messages: [...(meta?.messages || []), ...incoming],
          before: data.before ?? null,
          // A busca já é "antes da mais antiga na tela": uma página só = acabou.
          done: data.pages != null ? data.pages <= 1 : incoming.length === 0,
        };
        historyByJidRef.current = { ...historyByJidRef.current, [jid]: next };
        setHistoryByJid(prev => ({ ...prev, [jid]: next }));
        // Página sem nada para exibir não mexe na tela, e a rolagem não dispararia de novo.
        again = !incoming.length && !next.done && !!next.before && tries < 4;
        if (incoming.length) pendingScrollFixRef.current = prevHeight;
      }
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
    if (again) await loadOlder(jid, tries + 1);
  }, []);

  async function send() {
    if (!text.trim() || !selected || !instance) return;
    setSending(true);
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    // Grupo manda o JID cru (@g.us); 1:1 manda o telefone já normalizado, com "+".
    const target = selected.isGroup ? selected.jid : intl(selected.phone);
    await fetch('/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({
        to: target,
        message: text.trim(),
        sender: 'human', // dono digitou → a conversa passa a ser humana automaticamente
      }),
    });
    setText('');
    setSending(false);
    await loadAll();
    if (!selected.isGroup) await loadConvState(selected.phone);
    if (labels) loadLabels(); // enviar pela tela marca Atendimento humano
  }

  async function resumeAutomation() {
    if (!selected) return;
    setResuming(true);
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    await fetch('/api/conversations/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ to: intl(selected.phone), state: 'automation' }),
    });
    await loadConvState(selected.phone);
    if (labels) loadLabels();
    setResuming(false);
  }

  // Etiquetas da conversa (a lista junta o JID da conversa e a gêmea do mesmo celular).
  function convLabelIds(conv) {
    const ids = new Set();
    if (!conv) return ids;
    const own = conv.isGroup ? null : `${conv.phone}@s.whatsapp.net`;
    const jids = conv.isGroup ? [conv.jid] : [conv.jid, own, twinJid(own)];
    for (const j of new Set(jids.filter(Boolean))) for (const id of labelMap.conversations[j] || []) ids.add(id);
    return ids;
  }
  // Lista: etiquetas da conversa + do contato (sem repetir).
  function listLabelIds(conv) {
    const ids = convLabelIds(conv);
    for (const id of labelMap.contacts[conv.contact?.id] || []) ids.add(id);
    return ids;
  }
  // "Criar na hora" no cabeçalho (só quem gerencia etiquetas): cria ou acha a existente e aplica.
  async function createConvLabel(name) {
    const id = await labelsApi.createOrGet(name);
    await toggleConvLabel({ id, kind: 'user' }, true);
  }
  async function toggleConvLabel(label, add) {
    if (!selected) return;
    const target = selected.isGroup ? selected.jid : intl(selected.phone);
    await labelsApi.applyConversation(target, label.id, add ? 'add' : 'remove');
    await loadLabels();
    if (!selected.isGroup && label.kind === 'system') await loadConvState(selected.phone);
  }

  function mediaTypeOf(file) {
    if (file.type.startsWith('image/')) return 'image';
    if (file.type.startsWith('video/')) return 'video';
    return 'document';
  }

  async function handleFileSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // permite reenviar o mesmo arquivo depois
    if (!file || !selected || !instance) return;

    // Limite de segurança (Evolution/WhatsApp): 16MB
    if (file.size > 16 * 1024 * 1024) {
      alert('Arquivo muito grande. Máximo 16MB.');
      return;
    }

    setUploading(true);
    try {
      const companyId = (instance.instance_name || instance.instanceName).replace('flowmate-', '');
      const ext = file.name.includes('.') ? file.name.split('.').pop() : 'bin';
      const path = `${companyId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

      const { error: upErr } = await supabase.storage
        .from('whatsapp-media')
        .upload(path, file, { contentType: file.type, upsert: false });
      if (upErr) { alert('Erro ao subir arquivo: ' + upErr.message); setUploading(false); return; }

      const { data: pub } = supabase.storage.from('whatsapp-media').getPublicUrl(path);
      const mediaUrl = pub.publicUrl;

      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const target = selected.isGroup ? selected.jid : intl(selected.phone);
      const res = await fetch('/api/whatsapp/send-media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          to: target,
          mediaUrl,
          mediaType: mediaTypeOf(file),
          mimeType: file.type,
          fileName: file.name,
          caption: text.trim() || undefined,
          sender: 'human', // anexo enviado pelo dono também assume a conversa
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        alert('Erro ao enviar mídia: ' + (d.error || 'tente novamente'));
      } else {
        setText('');
      }
      await loadAll();
    } finally {
      setUploading(false);
    }
  }

  async function createGroup() {
    setGroupError('');
    if (!groupName.trim() || selectedIds.size === 0) {
      setGroupError('Preencha o nome do grupo e selecione ao menos 1 contato.');
      return;
    }
    setCreating(true);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          name: groupName.trim(),
          description: groupDesc.trim() || undefined,
          participantIds: [...selectedIds],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setGroupError(data.error || 'Erro ao criar grupo'); setCreating(false); return; }
      setShowCreateGroup(false);
      setGroupName(''); setGroupDesc(''); setGroupSearch(''); setSelectedIds(new Set()); setGroupError('');
      setFilter('groups');
      await loadAll(); // recarrega contatos/grupos/mensagens
      if (data.group) {
        setSelected({
          key: data.group.jid,
          jid: data.group.jid,
          phone: data.group.jid,
          name: data.group.name || groupName,
          contact: null,
          isGroup: true,
          group: data.group,
          last: null,
        });
      }
    } finally {
      setCreating(false);
    }
  }

  const currentMessages = selected
    ? [
        ...(historyByJid[selected.jid]?.messages || []).filter(h => !messages.some(m => m.message_id === h.message_id)),
        ...messages,
      ].sort((a, b) => a.timestamp - b.timestamp)
    : [];

  // Etiquetas são das conversas do número atual: no anterior não aparecem.
  const showLabels = !!labels && !archived;

  const baseList = filter === 'chats'
    ? conversations
    : filter === 'groups'
      ? groupConvs
      : mergedConvs(conversations, groupConvs);

  const filteredConversations = baseList.filter(c =>
    (c.name.toLowerCase().includes(search.toLowerCase()) ||
    String(c.phone || '').includes(search))
    && (!showLabels || !labelFilter || listLabelIds(c).has(labelFilter))
  );

  const modalContacts = contacts.filter(c =>
    c.phone && (
      c.name.toLowerCase().includes(groupSearch.toLowerCase()) ||
      c.phone.includes(groupSearch)
    )
  );

  if (loadingInstance) {
    return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>;
  }

  if (!instance || instance.status !== 'connected') {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 text-gray-400 p-6">
        <WifiOff className="w-12 h-12 text-gray-300" />
        <p className="font-semibold text-gray-600 text-lg">WhatsApp não conectado</p>
        <p className="text-sm text-center text-gray-400">
          Vá em <span className="font-semibold text-blue-500">Configurações → WhatsApp</span> para conectar o número da empresa.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100vh-56px)] overflow-hidden">

      {/* Lista de conversas */}
      <div className={`${selected ? 'hidden md:flex' : 'flex'} flex-col w-full md:w-80 border-r border-gray-100 bg-white`}>
        <div className="p-3 border-b border-gray-100">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-bold text-gray-800">Chats</h2>
            <div className="flex items-center gap-2">
              {canSend && !archived && (
                <button onClick={() => setShowCreateGroup(true)} title="Criar grupo"
                  className="text-gray-400 hover:text-blue-500 disabled:opacity-40 p-0.5">
                  <UsersRound className="w-4 h-4" />
                </button>
              )}
              {!archived && (
                <button onClick={() => syncMessages()} disabled={syncing} title="Importar conversas do WhatsApp"
                  className="text-gray-400 hover:text-blue-500 disabled:opacity-40">
                  <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin text-blue-400' : ''}`} />
                </button>
              )}
              <div className="flex items-center gap-1 text-xs text-green-500 font-medium">
                <Wifi className="w-3.5 h-3.5" />
                {instance.phone || 'Conectado'}
              </div>
            </div>
          </div>

          {/* Número: só aparece para o admin de empresa que já trocou de número */}
          {(archived || list?.lines?.archived?.length > 0) && (
            <select value={viewLine} onChange={e => chooseLine(e.target.value)} title="Escolher o número"
              className={`w-full mb-2 border rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-400 ${archived ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-gray-50 border-gray-100 text-gray-600'}`}>
              <option value="">Número atual</option>
              {(list?.lines?.archived || archivedLinesRef.current).map(l => <option key={l.id} value={l.id}>{lineLabel(l)}</option>)}
            </select>
          )}

          {/* Filtro: Todas | Conversas | Grupos */}
          <div className="flex bg-gray-100 rounded-lg p-0.5 mb-2">
            {[
              { k: 'all', label: 'Todas' },
              { k: 'chats', label: 'Conversas' },
              { k: 'groups', label: 'Grupos' },
            ].map(({ k, label }) => (
              <button key={k} onClick={() => setFilter(k)}
                className={`flex-1 text-xs font-medium py-1 rounded-md transition-colors ${filter === k ? 'bg-white shadow-sm text-gray-800' : 'text-gray-500 hover:text-gray-700'}`}>
                {label}
              </button>
            ))}
          </div>

          {showLabels && labels.length > 0 && (
            <select value={labelFilter} onChange={e => setLabelFilter(e.target.value)}
              title="Filtrar por etiqueta"
              className="w-full mb-2 bg-gray-50 border border-gray-100 rounded-lg px-2 py-1.5 text-xs text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-400">
              <option value="">Todas as etiquetas</option>
              {labels.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          )}

          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
            <input
              placeholder="Buscar por nome ou telefone..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full bg-gray-50 border border-gray-100 rounded-lg pl-8 pr-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {!list ? (
            <div className="text-center py-16 text-gray-400 text-sm px-4">
              {listError
                ? <><p className="font-medium">Não foi possível carregar as conversas</p>
                    <button onClick={() => loadAll()} className="mt-3 text-xs text-blue-500">Tentar de novo</button></>
                : <Loader2 className="w-6 h-6 mx-auto animate-spin" />}
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="text-center py-16 text-gray-400 text-sm px-4">
              <MessageCircle className="w-8 h-8 mx-auto mb-2 opacity-30" />
              {archived ? (
                <p className="font-medium">Nada neste número</p>
              ) : filter === 'groups' ? (
                <>
                  <p className="font-medium">Nenhum grupo ainda</p>
                  <p className="text-xs mt-1 text-gray-300">Crie um grupo com os contatos do CRM</p>
                  {canSend && (
                    <button onClick={() => setShowCreateGroup(true)} className="mt-3 flex items-center gap-1 text-xs text-blue-500 mx-auto">
                      <Plus className="w-3 h-3" /> Criar grupo
                    </button>
                  )}
                </>
              ) : (
                <>
                  <p className="font-medium">Nenhuma conversa ainda</p>
                  <p className="text-xs mt-1 text-gray-300">Só aparecem contatos cadastrados no CRM</p>
                  <button onClick={() => syncMessages()} disabled={syncing} className="mt-3 flex items-center gap-1 text-xs text-blue-500 mx-auto disabled:opacity-40">
                    <RefreshCw className={`w-3 h-3 ${syncing ? 'animate-spin' : ''}`} />
                    {syncing ? 'Importando...' : 'Importar conversas'}
                  </button>
                </>
              )}
            </div>
          ) : (
            filteredConversations.map(conv => (
              <button key={conv.key} onClick={() => setSelected(conv)}
                className={`w-full flex items-center gap-3 px-4 py-3 hover:bg-gray-50 transition-colors border-b border-gray-50 text-left
                  ${selected?.key === conv.key ? 'bg-blue-50 border-l-2 border-l-blue-500' : ''}`}>
                <GroupAvatar name={conv.name} isGroup={conv.isGroup} />
                <div className="flex-1 min-w-0">
                  <div className="flex justify-between items-baseline">
                    <p className="font-semibold text-sm text-gray-800 truncate">{conv.name}</p>
                    {conv.lastAt > 0 && <span className="text-xs text-gray-400 shrink-0 ml-1">{timeLabel(conv.lastAt)}</span>}
                  </div>
                  <p className="text-xs text-gray-400 truncate mt-0.5">
                    {conv.last
                      ? (conv.last.from_me
                          ? `Você: ${conv.last.content}`
                          : conv.isGroup && conv.last.contact_name
                            ? `${conv.last.contact_name}: ${conv.last.content}`
                            : conv.last.content)
                      : conv.lastAt > 0 ? 'Abra para ver o histórico' : 'Sem mensagens ainda'}
                  </p>
                  {showLabels && (() => {
                    const ls = pickLabels(labels, [...listLabelIds(conv)]);
                    return ls.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {ls.slice(0, 4).map(l => <LabelChip key={l.id} label={l} small />)}
                        {ls.length > 4 && <span className="text-[10px] text-gray-400">+{ls.length - 4}</span>}
                      </div>
                    );
                  })()}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* Área de mensagens */}
      {selected ? (
        <div className="flex-1 flex flex-col bg-gray-50">
          <div className="bg-white border-b border-gray-100 px-4 py-3 flex items-center gap-3">
            <button onClick={() => setSelected(null)} className="md:hidden text-gray-400 hover:text-gray-600">←</button>
            <button
              onClick={() => selected.contact && setEditContact(selected.contact)}
              className="flex items-center gap-3 flex-1 min-w-0 text-left group"
              title={selected.contact ? 'Ver / editar dados do contato' : undefined}>
              <GroupAvatar name={selected.name} isGroup={selected.isGroup} className="w-9 h-9" />
              <div className="min-w-0">
                <p className="font-semibold text-sm truncate group-hover:text-green-600 transition-colors">{selected.name}</p>
                <p className="text-xs text-gray-400 truncate">
                  {selected.isGroup
                    ? `${(selected.group?.participant_phones || []).length} participantes`
                    : selected.phone}
                </p>
              </div>
            </button>

            {/* Etiquetas ligadas: os chips da conversa entram no lugar do selo de estado
                (Atendimento humano/IA são etiquetas). "Devolver" continua enquanto humano. */}
            {archived ? (
              <span title="Conversa de um número anterior: só leitura"
                className="shrink-0 flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                <Archive className="w-3.5 h-3.5" /> <span className="hidden sm:inline">número anterior</span>
              </span>
            ) : labels ? (
              <div className="shrink-0 flex items-center gap-2 max-w-[55%]">
                {selected.isGroup && (
                  <span title="Grupo — a pausa de automação não se aplica"
                    className="shrink-0 flex items-center gap-1 text-xs font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-lg px-2 py-1">
                    <UsersRound className="w-3.5 h-3.5" />
                  </span>
                )}
                <LabelChips all={labels} current={pickLabels(labels, [...convLabelIds(selected)])}
                  onToggle={toggleConvLabel} allowSystem={!selected.isGroup} compact
                  onCreate={labelsCanManage ? createConvLabel : undefined}
                  onEdited={labelsCanManage ? () => window.dispatchEvent(new Event('flowmate:labels')) : undefined} />
                {!selected.isGroup && convState?.state === 'human' && (
                  <button onClick={resumeAutomation} disabled={resuming}
                    title="Devolver esta conversa para a automação (Atendimento IA)"
                    className="shrink-0 flex items-center gap-1.5 text-xs font-medium text-indigo-600 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg px-2.5 py-1.5 transition-colors disabled:opacity-50">
                    {resuming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
                    <span className="hidden lg:inline">Devolver p/ automação</span>
                  </button>
                )}
              </div>
            ) : selected.isGroup ? (
              <span title="Grupo — a pausa de automação não se aplica"
                className="shrink-0 flex items-center gap-1 text-xs font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-lg px-2 py-1">
                <UsersRound className="w-3.5 h-3.5" /> <span className="hidden sm:inline">grupo</span>
              </span>
            ) : convState?.state === 'human' ? (
              <div className="shrink-0 flex items-center gap-2">
                <span title={convState.state_by ? 'Você assumiu esta conversa' : 'Assumida pelo celular'}
                  className="flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                  👤 <span className="hidden sm:inline">você assumiu</span>
                </span>
                <button onClick={resumeAutomation} disabled={resuming}
                  title="Devolver esta conversa para a automação"
                  className="flex items-center gap-1.5 text-xs font-medium text-indigo-600 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg px-2.5 py-1.5 transition-colors disabled:opacity-50">
                  {resuming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
                  <span className="hidden sm:inline">Devolver p/ automação</span>
                </button>
              </div>
            ) : convState?.state === 'automation' ? (
              <span title="A automação está respondendo esta conversa"
                className="shrink-0 flex items-center gap-1 text-xs font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-lg px-2 py-1">
                🤖 <span className="hidden sm:inline">automação</span>
              </span>
            ) : null /* estado ainda não lido (ou leitura falhou): não afirma "automação" */}

            {selected.contact && (
              <button
                onClick={() => setEditContact(selected.contact)}
                title="Editar dados do lead"
                className="shrink-0 flex items-center gap-1.5 text-xs text-gray-500 hover:text-blue-600 border border-gray-200 hover:border-blue-200 rounded-lg px-2.5 py-1.5 transition-colors">
                <UserCog className="w-4 h-4" /> <span className="hidden sm:inline">Editar</span>
              </button>
            )}
          </div>

          <div ref={messagesBoxRef} onScroll={e => {
              const el = e.currentTarget;
              atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
              if (el.scrollTop < 40 && selected) loadOlder(selected.jid);
            }}
            className="flex-1 overflow-y-auto p-4 space-y-2">
            {loadingOlder && (
              <div className="flex justify-center py-1">
                <Loader2 className="w-4 h-4 animate-spin text-gray-300" />
              </div>
            )}
            {currentMessages.map((msg, i) => {
              const hasCaption = msg.content && !['[imagem]', '[vídeo]', '[áudio]', '[documento]', '[sticker]', '[mídia]'].includes(msg.content);
              const hasMedia = !!msg.media_url || MEDIA_TYPES.includes(msg.message_type) || msg.content === '[mídia]';
              const showSender = !msg.from_me && selected.isGroup && msg.contact_name;
              return (
              <div key={i} className={`flex flex-col ${msg.from_me ? 'items-end' : 'items-start'}`}>
                {showSender && (
                  <p className="text-[10px] font-semibold text-gray-400 mb-0.5 px-1">{msg.contact_name}</p>
                )}
                <div className={`max-w-[70%] px-3 py-2 rounded-2xl text-sm shadow-sm
                  ${msg.from_me ? 'bg-green-500 text-white rounded-br-sm' : 'bg-white text-gray-800 rounded-bl-sm border border-gray-100'}`}>
                  {hasMedia && <MediaAttachment msg={msg} />}
                  {hasCaption && <p>{msg.content}</p>}
                  <p className={`text-xs mt-1 ${msg.from_me ? 'text-green-100' : 'text-gray-400'}`}>{timeLabel(msg.timestamp)}</p>
                </div>
              </div>
            );})}
            <div ref={bottomRef} />
          </div>

          {/* CF-A · A6: envios da fila que ainda não saíram (pendente / falhou). Sem a fila
              ligada não há linhas e nada aparece. */}
          {outboxIssues.length > 0 && (
            <div className="bg-amber-50 border-t border-amber-200 px-3 py-2 space-y-1">
              {outboxIssues.map(o => (
                <div key={o.id} className="flex items-start gap-2 text-xs">
                  <span className={`shrink-0 font-medium ${o.status === 'failed' || o.status === 'dead' ? 'text-red-600' : 'text-amber-700'}`}>
                    {o.status === 'sending' ? 'Enviando…' : o.status === 'pending' ? 'Tentando de novo…' : 'Não enviada'}
                  </span>
                  <span className="text-gray-600 truncate">{o.content || '[mídia]'}</span>
                  {(o.status === 'failed' || o.status === 'dead') && o.last_error && (
                    <span className="text-gray-400 truncate" title={o.last_error}>· {o.last_error}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {archived && (
            <p className="bg-white border-t border-gray-100 p-3 text-center text-xs text-gray-400">
              Conversa do número anterior: só leitura. Para falar com este contato, volte para “Número atual”.
            </p>
          )}

          {canSend && !archived && (
            <div className="bg-white border-t border-gray-100 p-3 flex gap-2 items-center">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,video/*,application/pdf"
                onChange={handleFileSelected}
                className="hidden"
              />
              <button onClick={() => fileInputRef.current?.click()} disabled={uploading}
                title="Anexar foto, vídeo ou PDF"
                className="text-gray-400 hover:text-green-500 disabled:opacity-40 shrink-0 p-2">
                {uploading ? <Loader2 className="w-5 h-5 animate-spin text-green-500" /> : <Paperclip className="w-5 h-5" />}
              </button>
              <input
                value={text}
                onChange={e => setText(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !e.shiftKey && send()}
                placeholder={uploading ? 'Enviando anexo...' : 'Digite uma mensagem...'}
                disabled={uploading}
                className="flex-1 bg-gray-50 border border-gray-200 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-400 disabled:opacity-60"
              />
              <button onClick={send} disabled={!text.trim() || sending || uploading}
                className="bg-green-500 hover:bg-green-600 text-white rounded-xl px-4 py-2 disabled:opacity-50 transition-colors shrink-0">
                {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="hidden md:flex flex-1 items-center justify-center text-gray-300 flex-col gap-3">
          <MessageCircle className="w-16 h-16 opacity-20" />
          <p className="text-gray-400">Selecione uma conversa</p>
        </div>
      )}

      {/* Painel lateral de edição do contato (aberto pelo header do chat) */}
      {editContact && (
        <ContactPanel
          contact={editContact}
          onClose={() => setEditContact(null)}
          onSave={async () => {
            setEditContact(null);
            await loadAll(); // recarrega contatos → nome atualizado na conversa
          }}
        />
      )}

      {/* Modal: criar grupo */}
      {showCreateGroup && (
        <div className="fixed inset-0 bg-black/40 flex items-end md:items-center justify-center z-50"
          onClick={e => { if (e.target === e.currentTarget) { setSelectedIds(new Set()); setShowCreateGroup(false); } }}>
          <div className="bg-white w-full md:max-w-lg rounded-t-2xl md:rounded-2xl shadow-xl max-h-[92vh] flex flex-col">
            <div className="flex justify-between items-center px-5 py-4 border-b border-gray-100">
              <div>
                <h2 className="font-bold text-base">Novo grupo</h2>
                <p className="text-xs text-gray-400 mt-0.5">Cria o grupo no WhatsApp e adiciona os participantes</p>
              </div>
              <button onClick={() => { setSelectedIds(new Set()); setShowCreateGroup(false); }}>
                <X className="w-5 h-5 text-gray-400" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              <div>
                <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide block mb-1">Nome do grupo</label>
                <input
                  value={groupName}
                  onChange={e => setGroupName(e.target.value)}
                  placeholder="Ex: Pacientes — Convenio Unimed"
                  autoFocus
                  className="w-full border border-gray-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide block mb-1">Descrição (opcional)</label>
                <input
                  value={groupDesc}
                  onChange={e => setGroupDesc(e.target.value)}
                  placeholder="Ex: Avisos de horários e promoções"
                  className="w-full border border-gray-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                    Participantes ({selectedIds.size})
                  </label>
                  {selectedIds.size > 0 && (
                    <button onClick={() => setSelectedIds(new Set())} className="text-xs text-blue-500 hover:text-blue-700 font-medium">
                      Limpar
                    </button>
                  )}
                </div>
                <div className="relative mb-2">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                  <input
                    value={groupSearch}
                    onChange={e => setGroupSearch(e.target.value)}
                    placeholder="Buscar contato..."
                    className="w-full bg-gray-50 border border-gray-100 rounded-lg pl-8 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                  />
                </div>
                <div className="max-h-56 overflow-y-auto space-y-0.5 border border-gray-100 rounded-xl">
                  {modalContacts.length === 0 ? (
                    <p className="text-xs text-gray-400 text-center py-6">Nenhum contato com telefone cadastrado</p>
                  ) : (
                    modalContacts.map(c => {
                      const checked = selectedIds.has(c.id);
                      return (
                        <label key={c.id} className={`flex items-center gap-3 px-3 py-2 cursor-pointer transition-colors ${checked ? 'bg-blue-50' : 'hover:bg-gray-50'}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => setSelectedIds(prev => {
                              const next = new Set(prev);
                              if (next.has(c.id)) next.delete(c.id); else next.add(c.id);
                              return next;
                            })}
                            className="accent-blue-600"
                          />
                          <div className="w-8 h-8 rounded-full bg-green-100 flex items-center justify-center shrink-0">
                            <span className="text-xs font-bold text-green-600">{String(c.name || '?')[0].toUpperCase()}</span>
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-gray-800 truncate">{c.name}</p>
                            <p className="text-xs text-gray-400 truncate">{c.phone}</p>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              {groupError && <p className="text-sm text-red-500">{groupError}</p>}
            </div>

            <div className="px-5 py-4 border-t border-gray-100">
              <button
                onClick={createGroup}
                disabled={!groupName.trim() || selectedIds.size === 0 || creating}
                className="w-full bg-blue-600 hover:bg-blue-700 text-white rounded-xl py-2.5 text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <UsersRound className="w-4 h-4" />}
                Criar grupo ({selectedIds.size})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}