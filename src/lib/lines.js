import { supabase } from './supabase';
import { auth } from './auth';

// Números (linhas) da empresa e lista do Chats, pelo servidor (api/conversations/[...path].js):
// a tela não lê a tabela conversations direto.
async function call(path) {
  const session = await supabase.auth.getSession();
  const token = session.data.session?.access_token;
  const res = await fetch(`/api/conversations/${path}`, { headers: { 'Authorization': `Bearer ${token}` } });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Object.assign(new Error(data?.message || 'Não foi possível carregar.'), { status: res.status });
  return data;
}

// Lista de um número: sem lineId, o atual. → { line_id, archived, lines, conversations, groups, … }
export const chatList = lineId => call(`list${lineId ? `?line=${encodeURIComponent(lineId)}` : ''}`);

// Id do número atual (null = empresa nunca conectou). Falha de leitura lança: quem chama não mostra
// nem envia nada sem saber de qual número é.
let cache = { at: 0, promise: null };
export function currentLineId() {
  const company = auth.currentCompanyId();   // entrou com outra empresa sem recarregar a página
  if (!cache.promise || cache.company !== company || Date.now() - cache.at > 60_000) {
    cache = { at: Date.now(), company, promise: call('lines').then(d => d.current?.id ?? null) };
    cache.promise.catch(() => { cache = { at: 0, promise: null }; });
  }
  return cache.promise;
}
