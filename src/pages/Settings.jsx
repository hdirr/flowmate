import { useState, useEffect } from 'react';
import { permissionsStore, ROLE_LABELS, DEFAULT_PERMISSIONS, auth } from '../lib/auth';
import { RotateCcw, ShieldCheck, Smartphone, Wifi, WifiOff, Loader2, RefreshCw, Webhook, Copy, Check, KeyRound, Activity, Tag } from 'lucide-react';
import HealthPanel from '../components/HealthPanel';
import LabelsPanel from '../components/LabelsPanel';
import { labelsApi } from '../lib/labels';
import { supabase } from '../lib/supabase';
import { db } from '../lib/store';
import QRCode from 'react-qrcode-logo';
import { WEBHOOK_EVENTS } from '../../api/_lib/events.js';

// A lista oficial dos eventos é api/_lib/events.js (a mesma do GET /v1/webhook-events).
// A tela mostra só os que já saem hoje (available: true) — P1-W3 — e, dos que dependem de uma
// chave da empresa (feature), só com a chave ligada.
const outboundEvents = features => WEBHOOK_EVENTS
  .filter(e => e.available && (!e.feature || features[e.feature]))
  .map(e => ({ value: e.event, label: e.label || e.description, hint: e.hint }));

// Normaliza URLs coladas do painel (ex: webhook.site dá a URL de VISUALIZAÇÃO,
// que não recebe POST). Converte pra URL que de fato aceita a requisição.
function normalizeWebhookUrl(raw) {
  let url = (raw || '').trim();
  if (!url) return '';
  // https://webhook.site/#!/view/<uuid>[/...]  →  https://webhook.site/<uuid>
  const m = url.match(/^(https?:\/\/[^/]+)\/#!\/view\/([0-9a-fA-F-]{36})/);
  if (m) return `${m[1]}/${m[2]}`;
  // Qualquer outra coisa com fragmento (#) não é endpoint — corta o fragmento
  return url.split('#')[0];
}

const MODULES = {
  pipeline:    { label: 'Pipeline',    actions: { view_all: 'Ver todos', view_own: 'Ver próprios', create: 'Criar', edit: 'Editar', remove: 'Remover' } },
  contacts:    { label: 'Contatos',    actions: { view_all: 'Ver todos', view_own: 'Ver próprios', create: 'Criar', edit: 'Editar', remove: 'Remover' } },
  chats:       { label: 'Chats',       actions: { view_all: 'Ver todos', view_own: 'Ver próprios', send: 'Enviar mensagem' } },
  automations: { label: 'Automações',  actions: { view: 'Ver', create: 'Criar', edit: 'Editar', remove: 'Remover', execute: 'Executar' } },
  import:      { label: 'Importar',    actions: { access: 'Acessar' } },
  users:       { label: 'Usuários',    actions: { view: 'Ver', create: 'Criar', edit: 'Editar', remove: 'Remover' } },
  settings:    { label: 'Configurações', actions: { access: 'Acessar' } },
};

const ROLES = ['admin', 'manager', 'seller'];

export default function Settings() {
  const isAdmin = auth.isAdmin();
  // Gerente com "Configurações" marcado nas permissões entra só na aba Etiquetas; as demais
  // abas continuam só do admin.
  const canSettings = auth.can('settings', 'access');
  const [perms, setPerms] = useState(() => permissionsStore.get());
  const [activeRole, setActiveRole] = useState('manager');
  const [saved, setSaved] = useState(false);

  // WhatsApp
  const [waInstance, setWaInstance] = useState(null);
  const [waQr, setWaQr] = useState(null);
  const [waLoading, setWaLoading] = useState(false);
  const [waError, setWaError] = useState(null);
  const [waQrExpired, setWaQrExpired] = useState(false);
  // Troca de número: null | { available, last }. waChanging = aguardando o QR do número novo.
  const [waChange, setWaChange] = useState(null);
  const [waChanging, setWaChanging] = useState(false);
  const [waTab, setWaTab] = useState(isAdmin ? 'permissions' : 'labels');

  // Integrações
  const [integ, setInteg] = useState(null);
  const [integUrl, setIntegUrl] = useState('');
  const [integEvents, setIntegEvents] = useState([]);
  const [integSaved, setIntegSaved] = useState(false);
  const [copied, setCopied] = useState('');
  const appOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  async function loadIntegrations() {
    const data = await db.integrations.get();
    setInteg(data);
    setIntegUrl(data?.webhook_url || '');
    setIntegEvents(data?.webhook_events || []);
  }
  useEffect(() => { if (isAdmin) loadIntegrations(); }, [isAdmin]);

  async function saveIntegrations() {
    const url = normalizeWebhookUrl(integUrl);
    setIntegUrl(url); // mostra a URL corrigida de volta pro usuário
    await db.integrations.save({ webhook_url: url, webhook_events: integEvents, enabled: true });
    await loadIntegrations();
    setIntegSaved(true);
    setTimeout(() => setIntegSaved(false), 1800);
  }
  async function regenKey() {
    if (!confirm('Gerar uma nova chave? A chave atual deixará de funcionar imediatamente.')) return;
    await db.integrations.regenerateKey();
    await loadIntegrations();
  }
  async function regenSecret() {
    if (!confirm('Gerar um novo segredo? As assinaturas passarão a usar o novo — atualize no n8n.')) return;
    await db.integrations.regenerateWebhookSecret();
    await loadIntegrations();
  }
  function toggleIntegEvent(ev) {
    setIntegEvents(prev => prev.includes(ev) ? prev.filter(e => e !== ev) : [...prev, ev]);
  }
  function copy(text, tag) {
    navigator.clipboard?.writeText(text);
    setCopied(tag);
    setTimeout(() => setCopied(''), 1500);
  }

  async function fetchWaStatus() {
    const session = await supabase.auth.getSession();
    const token = session.data.session?.access_token;
    const res = await fetch('/api/whatsapp/status', {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    if (!res.ok) return false;
    const data = await res.json();
    const connected = data.status === 'connected';
    setWaInstance(connected ? data : null);
    return connected;
  }

  useEffect(() => { fetchWaStatus(); }, []);

  // Saúde da linha (CF-A · A5). 404 feature_off / 403 → sem aba (health fica null).
  const [health, setHealth] = useState(null);
  const [healthLoading, setHealthLoading] = useState(false);
  async function loadHealth() {
    setHealthLoading(true);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/health', { headers: { 'Authorization': `Bearer ${token}` } });
      // Chave desligada/sem permissão (404/403) → sem aba. Outra falha no "Atualizar" mantém
      // o último dado na tela em vez de apagá-la.
      if (res.ok) setHealth(await res.json());
      else if (res.status === 404 || res.status === 403) setHealth(null);
    } catch { /* mantém o último dado */ }
    setHealthLoading(false);
  }
  useEffect(() => { if (isAdmin) loadHealth(); }, [isAdmin]);

  // Etiquetas (PLANO-ETIQUETAS, ET-4). Chave labels desligada → null → sem aba.
  const [labelsData, setLabelsData] = useState(null);
  const [labelsLoaded, setLabelsLoaded] = useState(false);
  async function loadLabels() {
    try { setLabelsData(await labelsApi.list({ counts: true })); }
    catch { /* mantém o último dado */ }
    setLabelsLoaded(true);
  }
  useEffect(() => { if (canSettings) loadLabels(); }, [canSettings]);
  const OUTBOUND_EVENTS = outboundEvents({ labels: !!labelsData });

  // Só com a tabela do histórico criada (available) o botão de trocar número aparece.
  async function loadWaChange() {
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/change-number', { headers: { 'Authorization': `Bearer ${token}` } });
      if (res.ok) setWaChange(await res.json());
    } catch { /* sem o botão */ }
  }
  useEffect(() => { if (isAdmin) loadWaChange(); }, [isAdmin]);

  // O QR do WhatsApp vale pouco tempo. Antes de dar como expirado, confere se já conectou.
  useEffect(() => {
    if (!waQr) return;
    let alive = true;
    const t = setTimeout(async () => {
      let connected = false;
      try { connected = await fetchWaStatus(); } catch { /* sem resposta: trata como expirado */ }
      if (!alive) return;
      if (connected) { setWaQr(null); setWaChanging(false); loadWaChange(); }
      else setWaQrExpired(true);
    }, 40_000);
    return () => { alive = false; clearTimeout(t); };
  }, [waQr]);

  async function changeNumber() {
    if (!confirm('O número atual será desconectado do FlowMate. As conversas já salvas no FlowMate continuam. Depois disso aparece um QR para conectar outro número.\n\nDesconectar agora?')) return;
    setWaLoading(true);
    setWaError(null);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/change-number', { method: 'POST', headers: { 'Authorization': `Bearer ${token}` } });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.disconnected) {
        setWaError(data?.message || 'Não deu para confirmar se o número foi desconectado. Aguarde um minuto e clique em atualizar.');
        setWaLoading(false);
        return;
      }
    } catch {
      setWaError('Sem resposta do servidor. Aguarde um minuto e clique em atualizar para ver a situação.');
      setWaLoading(false);
      return;
    }
    setWaChanging(true);
    setWaInstance(null);
    await connectWhatsApp({ fresh: true });
  }

  async function connectWhatsApp({ fresh = false } = {}) {
    setWaLoading(true);
    setWaQr(null);
    setWaQrExpired(false);
    setWaError(null);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch('/api/whatsapp/connect', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, ...(fresh ? { 'Content-Type': 'application/json' } : {}) },
        ...(fresh ? { body: JSON.stringify({ fresh: true }) } : {}),
      });
      const data = await res.json();
      if (data.connected) {
        setWaChanging(false);
        await fetchWaStatus();
      } else if (typeof data.qr === 'string' && data.qr) {
        setWaQr(data.qr);
      } else if (data.qr) {
        // Formato inesperado (não-string) — evita quebrar a tela inteira em .startsWith.
        setWaError(`Formato de QR inesperado na resposta: ${JSON.stringify(data.qr)}`);
      } else {
        setWaError(data.error || `Sem QR code na resposta: ${JSON.stringify(data)}`);
      }
    } catch (e) {
      setWaError(e.message);
    }
    setWaLoading(false);
  }

  async function refreshWaStatus() {
    const connected = await fetchWaStatus();
    setWaQr(null);
    setWaError(null);
    if (connected) { setWaChanging(false); loadWaChange(); }
  }

  if (!isAdmin && (!canSettings || (labelsLoaded && !labelsData))) {
    return (
      <div className="p-6 flex flex-col items-center justify-center gap-3 text-gray-500 mt-16">
        <ShieldCheck className="w-10 h-10 text-gray-300" />
        <p className="font-medium">Sem permissão para acessar esta página.</p>
      </div>
    );
  }

  // Não-admin (gerente com Configurações): só a aba Etiquetas.
  if (!isAdmin) {
    return (
      <div className="p-4 md:p-6 max-w-3xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-bold">Configurações</h1>
        </div>
        {labelsData
          ? <LabelsPanel data={labelsData} onReload={loadLabels} />
          : <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-gray-300" /></div>}
      </div>
    );
  }

  async function toggle(module, action) {
    const current = perms[activeRole]?.[module]?.[action] ?? false;
    const updated = {
      ...perms,
      [activeRole]: {
        ...perms[activeRole],
        [module]: { ...perms[activeRole]?.[module], [action]: !current },
      },
    };
    setPerms(updated);
    await permissionsStore.set(activeRole, module, action, !current);
    showSaved();
  }

  async function reset() {
    if (!confirm(`Resetar permissões do ${ROLE_LABELS[activeRole].label} para o padrão?`)) return;
    await permissionsStore.reset(activeRole);
    setPerms(permissionsStore.get());
    showSaved();
  }

  function showSaved() {
    setSaved(true);
    setTimeout(() => setSaved(false), 1800);
  }

  const roleInfo = ROLE_LABELS[activeRole];

  return (
    <div className="p-4 md:p-6 max-w-3xl mx-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-bold">Configurações</h1>
        <p className="text-sm text-gray-400 mt-0.5">Configure permissões e integrações</p>
      </div>

      {/* Tabs principais */}
      <div className="flex flex-wrap gap-2 mb-6">
        <button onClick={() => setWaTab('permissions')}
          className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border
            ${waTab === 'permissions' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
          Permissões
        </button>
        <button onClick={() => setWaTab('whatsapp')}
          className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border flex items-center gap-2
            ${waTab === 'whatsapp' ? 'bg-green-500 text-white border-green-500' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
          <Smartphone className="w-4 h-4" /> WhatsApp
          {waInstance?.status === 'connected' && <span className="w-2 h-2 rounded-full bg-green-400 inline-block" />}
        </button>
        <button onClick={() => setWaTab('integrations')}
          className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border flex items-center gap-2
            ${waTab === 'integrations' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
          <Webhook className="w-4 h-4" /> Integrações
        </button>
        {labelsData && (
          <button onClick={() => setWaTab('labels')}
            className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border flex items-center gap-2
              ${waTab === 'labels' ? 'bg-amber-500 text-white border-amber-500' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
            <Tag className="w-4 h-4" /> Etiquetas
          </button>
        )}
        {health && (
          <button onClick={() => setWaTab('health')}
            className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border flex items-center gap-2
              ${waTab === 'health' ? 'bg-gray-800 text-white border-gray-800' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
            <Activity className="w-4 h-4" /> Saúde
            {health.alerts?.length > 0 && <span className="w-2 h-2 rounded-full bg-red-500 inline-block" />}
          </button>
        )}
      </div>

      {/* Tab Etiquetas (PLANO-ETIQUETAS · ET-4): só com a chave `labels` da empresa ligada */}
      {waTab === 'labels' && labelsData && (
        <LabelsPanel data={labelsData} onReload={loadLabels} />
      )}

      {/* Tab Saúde (CF-A · A5): só aparece com a chave `health` da empresa ligada */}
      {waTab === 'health' && health && (
        <HealthPanel data={health} loading={healthLoading} onRefresh={loadHealth} />
      )}

      {/* Tab Integrações */}
      {waTab === 'integrations' && (
        <div className="space-y-6">
          {/* Webhook de saída */}
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
            <h3 className="font-bold text-gray-800 flex items-center gap-2"><Webhook className="w-4 h-4 text-indigo-500" /> Webhook de saída</h3>
            <p className="text-sm text-gray-400 mt-0.5 mb-4">Envie eventos do CRM para o n8n, Zapier, Make ou qualquer URL. Disparamos um POST quando o evento acontece.</p>

            <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1 block">URL de destino</label>
            <input value={integUrl} onChange={e => setIntegUrl(e.target.value)}
              placeholder="https://seu-n8n.com/webhook/flowmate"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400" />
            {integUrl && normalizeWebhookUrl(integUrl) !== integUrl.trim() && (
              <p className="text-xs text-amber-600 mt-1 mb-3">
                ⚠️ Essa é uma URL de visualização (não recebe POST). Ao salvar, vamos corrigir para:{' '}
                <code className="bg-amber-50 px-1 rounded">{normalizeWebhookUrl(integUrl)}</code>
              </p>
            )}
            <div className="mb-4" />

            <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1 block">Eventos a enviar</label>
            <p className="text-xs text-gray-400 mb-2">Se <b>nenhum</b> for marcado, enviamos <b>todos</b>. Marcar um filtra os demais.</p>
            <div className="space-y-1.5 mb-4">
              {OUTBOUND_EVENTS.map(ev => {
                const on = integEvents.includes(ev.value);
                return (
                  <button key={ev.value} type="button" onClick={() => toggleIntegEvent(ev.value)}
                    className={`w-full flex items-start gap-3 px-3 py-2 rounded-lg border text-sm text-left transition-colors
                      ${on ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 hover:bg-gray-50'}`}>
                    <span className={`w-4 h-4 mt-0.5 rounded flex items-center justify-center shrink-0 ${on ? 'bg-indigo-500' : 'border border-gray-300'}`}>
                      {on && <Check className="w-3 h-3 text-white" />}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block">{ev.label}</span>
                      {ev.hint && <span className="block text-xs text-gray-400 mt-0.5">{ev.hint}</span>}
                    </span>
                    <code className="text-xs text-gray-400 shrink-0">{ev.value}</code>
                  </button>
                );
              })}
            </div>
            <button onClick={saveIntegrations}
              className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors ${integSaved ? 'bg-green-500 text-white' : 'bg-indigo-600 text-white hover:bg-indigo-700'}`}>
              {integSaved ? 'Salvo ✓' : 'Salvar webhook'}
            </button>

            {/* Assinatura HMAC — requisito de lançamento, não opcional */}
            <div className="mt-6 pt-5 border-t border-gray-100">
              <h4 className="text-sm font-bold text-gray-800 flex items-center gap-2 mb-1">
                <ShieldCheck className="w-4 h-4 text-indigo-500" /> Assinatura (HMAC)
              </h4>
              <p className="text-xs text-gray-400 mb-3">
                Todo POST vai assinado. Verifique no n8n para garantir que o evento veio mesmo do FlowMate —
                sem isso, quem descobrir sua URL consegue forjar eventos.
              </p>

              <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1 block">Segredo de assinatura</label>
              <div className="flex items-center gap-2 mb-3">
                <code className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs text-gray-600 truncate">
                  {integ?.webhook_secret || '— salve o webhook para gerar —'}
                </code>
                {integ?.webhook_secret && (
                  <button onClick={() => copy(integ.webhook_secret, 'secret')} className="text-gray-400 hover:text-indigo-600 p-2">
                    {copied === 'secret' ? <Check className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4" />}
                  </button>
                )}
                <button onClick={regenSecret} title="Gerar novo segredo" className="text-gray-400 hover:text-red-500 p-2">
                  <RotateCcw className="w-4 h-4" />
                </button>
              </div>

              <p className="text-xs text-gray-500 mb-1.5">Headers enviados em cada POST:</p>
              <div className="bg-gray-900 rounded-xl p-3 overflow-x-auto mb-3">
                <pre className="text-xs text-gray-300 whitespace-pre">{`X-Flowmate-Event-Id:   <uuid do evento>
X-Flowmate-Timestamp:  <unix seconds>
X-Flowmate-Signature:  sha256=<hex>`}</pre>
              </div>

              <p className="text-xs text-gray-500 mb-1.5">Como verificar (nó Code do n8n):</p>
              {/* Mesmo código do INTEGRATIONS.md (Parte 2, Passo 3): corpo bruto, tempo constante
                  e janela de 5 min. Reserializar o JSON quebra a assinatura com acento/emoji. */}
              <p className="text-xs text-amber-600 mb-1.5">
                No nó Webhook do n8n, ligue <b>Options → Raw Body</b>. Sem isso a verificação falha com acentos e emojis.
              </p>
              <div className="bg-gray-900 rounded-xl p-3 overflow-x-auto">
                <pre className="text-xs text-gray-300 whitespace-pre">{`const crypto = require('crypto');
const secret = '${integ?.webhook_secret || 'SEU_SEGREDO'}';

const item = $input.first();

// Corpo BRUTO: com "Raw Body" ligado, chega como binário base64. Nada de JSON.stringify.
const rawBody = Buffer.from(item.binary.data.data, 'base64').toString('utf8');

const ts  = item.json.headers['x-flowmate-timestamp'];
const sig = item.json.headers['x-flowmate-signature'];

const expected = 'sha256=' + crypto
  .createHmac('sha256', secret)
  .update(\`\${ts}.\${rawBody}\`)
  .digest('hex');

const a = Buffer.from(sig || '');
const b = Buffer.from(expected);
if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
  throw new Error('Assinatura inválida');
}

// anti-replay: rejeita evento com mais de 5 min
if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
  throw new Error('Timestamp fora da janela');
}

// só parseia depois de validar o cru
return [{ json: JSON.parse(rawBody) }];`}</pre>
              </div>

              <p className="text-xs text-gray-400 mt-2">
                O payload traz <code className="bg-gray-100 px-1 rounded">event_id</code> único —
                use para <b>deduplicar</b> (quando o retry entrar, o mesmo evento pode chegar duas vezes).
              </p>
            </div>
          </div>

          {/* API de entrada */}
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
            <h3 className="font-bold text-gray-800 flex items-center gap-2"><KeyRound className="w-4 h-4 text-indigo-500" /> API de entrada</h3>
            <p className="text-sm text-gray-400 mt-0.5 mb-4">Deixe plataformas externas criarem contatos/leads no FlowMate. Use a chave abaixo no header <code className="bg-gray-100 px-1 rounded">x-api-key</code>.</p>

            <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1 block">Endpoint</label>
            <div className="flex items-center gap-2 mb-3">
              <code className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs text-gray-600 truncate">POST {appOrigin}/api/public/lead</code>
              <button onClick={() => copy(`${appOrigin}/api/public/lead`, 'url')} className="text-gray-400 hover:text-indigo-600 p-2">
                {copied === 'url' ? <Check className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>

            <label className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1 block">Sua chave (x-api-key)</label>
            <div className="flex items-center gap-2 mb-4">
              <code className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs text-gray-600 truncate">{integ?.api_key || '— rode o SQL para gerar —'}</code>
              {integ?.api_key && (
                <button onClick={() => copy(integ.api_key, 'key')} className="text-gray-400 hover:text-indigo-600 p-2">
                  {copied === 'key' ? <Check className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4" />}
                </button>
              )}
              <button onClick={regenKey} title="Gerar nova chave" className="text-gray-400 hover:text-red-500 p-2"><RotateCcw className="w-4 h-4" /></button>
            </div>

            <div className="bg-gray-900 rounded-xl p-3 overflow-x-auto">
              <pre className="text-xs text-gray-300 whitespace-pre">{`curl -X POST ${appOrigin}/api/public/lead \\
  -H "x-api-key: ${integ?.api_key || 'SUA_CHAVE'}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"João","phone":"31999998888","pipeline_name":"Funil principal"}'`}</pre>
            </div>
            <p className="text-xs text-gray-400 mt-2">Campos: <b>name</b> (obrigatório), phone, email, stage_id ou pipeline_name (opcionais).</p>
          </div>
        </div>
      )}

      {/* Tab WhatsApp */}
      {waTab === 'whatsapp' && (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
          <div className="flex items-center justify-between mb-5">
            <div>
              <h3 className="font-bold text-gray-800">Conexão WhatsApp</h3>
              <p className="text-sm text-gray-400 mt-0.5">Conecte o número da empresa para enviar e receber mensagens</p>
            </div>
            <button onClick={refreshWaStatus} className="text-gray-400 hover:text-gray-600">
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>

          {waInstance?.status === 'connected' ? (
            <>
            <div className="flex items-center gap-4 bg-green-50 border border-green-100 rounded-xl p-4">
              <div className="w-12 h-12 bg-green-100 rounded-full flex items-center justify-center">
                <Wifi className="w-6 h-6 text-green-500" />
              </div>
              <div>
                <p className="font-semibold text-green-700">WhatsApp conectado!</p>
                <p className="text-sm text-green-600">{waInstance.phone || 'Número ativo'}</p>
              </div>
              <button onClick={() => connectWhatsApp()} disabled={waLoading} className="ml-auto text-xs text-gray-400 hover:text-gray-600 border border-gray-200 rounded-lg px-3 py-1.5 disabled:opacity-50">
                Reconectar
              </button>
            </div>
            {waError && (
              <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-4 py-3 mt-3 break-words">{waError}</div>
            )}
            {isAdmin && waChange?.available && (
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button onClick={changeNumber} disabled={waLoading}
                  className="flex items-center gap-2 text-sm text-red-600 hover:bg-red-50 border border-red-200 rounded-xl px-4 py-2 disabled:opacity-50">
                  {waLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <WifiOff className="w-4 h-4" />}
                  {waLoading ? 'Aguarde...' : 'Desconectar e conectar outro número'}
                </button>
                {waChange.last && (
                  <p className="text-xs text-gray-400">
                    Última troca: {waChange.last.old_phone || 'número não identificado'}
                    {waChange.last.new_phone ? ` → ${waChange.last.new_phone}` : ''}
                    {waChange.last.disconnected_at ? ` em ${new Date(waChange.last.disconnected_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}` : ''}
                  </p>
                )}
              </div>
            )}
            </>
          ) : (
            <div className="text-center">
              {!waQr ? (
                <div className="py-8">
                  <WifiOff className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                  <p className="text-gray-500 mb-4">
                    {waChanging ? 'Número anterior desconectado. Falta conectar o novo.' : 'Nenhum WhatsApp conectado'}
                  </p>
                  {waError && (
                    <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-4 py-3 mb-4 text-left break-all">
                      {waError}
                    </div>
                  )}
                  <button onClick={() => connectWhatsApp({ fresh: waChanging })} disabled={waLoading}
                    className="bg-green-500 hover:bg-green-600 text-white px-6 py-2.5 rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-2 mx-auto">
                    {waLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Smartphone className="w-4 h-4" />}
                    {waLoading ? 'Gerando QR code...' : waChanging ? 'Gerar novo QR' : 'Conectar WhatsApp'}
                  </button>
                </div>
              ) : (
                <div className="py-4">
                  {waChanging && (
                    <p className="text-sm font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2 mb-4">Leia com o WhatsApp do novo número</p>
                  )}
                  <p className="text-sm text-gray-500 mb-4">Abra o WhatsApp no celular → Dispositivos conectados → Conectar dispositivo → Escaneie o QR code</p>
                  <div className={`flex justify-center mb-4 ${waQrExpired ? 'opacity-20 pointer-events-none' : ''}`}>
                    {typeof waQr === 'string' && waQr.startsWith('data:') ? (
                      <img src={waQr} alt="QR Code WhatsApp" className="w-56 h-56 rounded-xl border border-gray-100" />
                    ) : (
                      <QRCode value={waQr} size={220} logoImage="/logo.png" logoWidth={40} />
                    )}
                  </div>
                  {waQrExpired && (
                    <div className="mb-4">
                      <p className="text-sm text-gray-600 mb-2">Este QR expirou.</p>
                      <button onClick={() => connectWhatsApp({ fresh: true })} disabled={waLoading}
                        className="bg-green-500 hover:bg-green-600 text-white px-5 py-2 rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-2 mx-auto">
                        <RefreshCw className="w-4 h-4" /> Gerar novo QR
                      </button>
                    </div>
                  )}
                  <button onClick={refreshWaStatus} className="flex items-center gap-2 text-sm text-blue-500 hover:text-blue-600 mx-auto">
                    <RefreshCw className="w-3.5 h-3.5" /> Já escaneei — verificar conexão
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab Permissões */}
      {waTab === 'permissions' && <>
      {/* Role tabs */}
      <div className="flex gap-2 mb-6">
        {ROLES.map(r => {
          const rl = ROLE_LABELS[r];
          const active = r === activeRole;
          return (
            <button key={r} onClick={() => setActiveRole(r)}
              className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors border
                ${active ? 'text-white border-transparent shadow' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}
              style={active ? { backgroundColor: rl.color, borderColor: rl.color } : {}}>
              {rl.label}
            </button>
          );
        })}
      </div>

      {/* Aviso admin */}
      {activeRole === 'admin' && (
        <div className="bg-indigo-50 border border-indigo-100 text-indigo-700 text-sm px-4 py-3 rounded-xl mb-4 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0" />
          Admins sempre têm acesso total ao sistema. Permissões não se aplicam a este papel.
        </div>
      )}

      {/* Tabela de permissões */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
        {Object.entries(MODULES).map(([modKey, mod], idx) => (
          <div key={modKey} className={`${idx > 0 ? 'border-t border-gray-100' : ''}`}>
            <div className="px-5 py-3 bg-gray-50 border-b border-gray-100">
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{mod.label}</span>
            </div>
            <div className="divide-y divide-gray-50">
              {Object.entries(mod.actions).map(([actKey, actLabel]) => {
                const enabled = perms[activeRole]?.[modKey]?.[actKey] ?? false;
                const isAdminRole = activeRole === 'admin';
                return (
                  <div key={actKey} className="flex items-center justify-between px-5 py-3">
                    <span className="text-sm text-gray-600">{actLabel}</span>
                    <button
                      onClick={() => !isAdminRole && toggle(modKey, actKey)}
                      disabled={isAdminRole}
                      className={`relative w-11 h-6 rounded-full transition-colors duration-200 ${
                        enabled || isAdminRole ? 'bg-blue-500' : 'bg-gray-200'
                      } ${isAdminRole ? 'cursor-default opacity-60' : 'cursor-pointer'}`}>
                      <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform duration-200
                        ${enabled || isAdminRole ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between mt-4">
        <button onClick={reset} disabled={activeRole === 'admin'}
          className="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-700 disabled:opacity-40 disabled:cursor-default">
          <RotateCcw className="w-4 h-4" /> Restaurar padrão
        </button>
        {saved && (
          <span className="text-sm text-green-600 font-medium animate-pulse">Salvo automaticamente ✓</span>
        )}
      </div>
      </>}
    </div>
  );
}
