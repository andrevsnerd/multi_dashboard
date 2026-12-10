import {
  ML_API,
  ML_AUTH_URL,
  ML_TOKEN_URL,
  getMlCredentials,
  getMlRedirectUri,
  type MlCompany,
} from "./config";
import {
  decryptToken,
  getConexao,
  gravarRenovacao,
  registrarErroConexao,
  salvarConexao,
  travarRenovacao,
} from "./store";

/** Renova quando faltar menos que isso (o access token do ML dura 6 h). */
const MARGEM_RENOVACAO_MS = 10 * 60_000;

interface MlTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
  user_id: number;
  refresh_token?: string;
}

export interface MlUserMe {
  id: number;
  nickname: string;
  site_id: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  seller_reputation?: {
    level_id?: string | null;
    power_seller_status?: string | null;
    transactions?: { total?: number; completed?: number; canceled?: number };
  };
  status?: { site_status?: string };
}

function credenciais() {
  const creds = getMlCredentials();
  if (!creds) throw new Error("Mercado Livre não configurado (ML_CLIENT_ID / ML_CLIENT_SECRET ausentes).");
  return creds;
}

async function lerErro(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as { message?: string; error?: string; error_description?: string };
    return `${res.status} ${j.error ?? ""} ${j.message ?? j.error_description ?? ""}`.trim();
  } catch {
    return `${res.status} ${text.slice(0, 300)}`.trim();
  }
}

async function postToken(body: Record<string, string>): Promise<MlTokenResponse> {
  const res = await fetch(ML_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body).toString(),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Mercado Livre recusou o token: ${await lerErro(res)}`);
  return (await res.json()) as MlTokenResponse;
}

/** URL para onde o navegador vai autorizar a conta (logado na conta SCARF ME do ML). */
export function montarUrlAutorizacao(state: string): string {
  const { clientId } = credenciais();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: getMlRedirectUri(),
    state,
  });
  return `${ML_AUTH_URL}?${q.toString()}`;
}

async function buscarUsuario(accessToken: string): Promise<MlUserMe> {
  const res = await fetch(`${ML_API}/users/me`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Falha ao ler /users/me: ${await lerErro(res)}`);
  return (await res.json()) as MlUserMe;
}

/** Troca o `code` do retorno pelo par de tokens e grava a conexão. */
export async function concluirAutorizacao(company: MlCompany, code: string, username: string): Promise<MlUserMe> {
  const { clientId, clientSecret } = credenciais();
  const tok = await postToken({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: getMlRedirectUri(),
  });
  if (!tok.refresh_token) {
    // Sem offline_access o ML não devolve refresh token e a conexão morreria em 6 h.
    throw new Error("O Mercado Livre não devolveu refresh token: ative o escopo offline_access na aplicação.");
  }
  const me = await buscarUsuario(tok.access_token);
  await salvarConexao({
    company,
    mlUserId: String(tok.user_id ?? me.id),
    nickname: me.nickname ?? null,
    siteId: me.site_id ?? null,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresInSeconds: tok.expires_in,
    scope: tok.scope ?? null,
    conectadoPor: username,
  });
  return me;
}

function aindaValido(expiresAt: string): boolean {
  return new Date(expiresAt).getTime() - Date.now() > MARGEM_RENOVACAO_MS;
}

async function renovar(company: MlCompany, refreshTokenEnc: string): Promise<string> {
  const { clientId, clientSecret } = credenciais();
  try {
    const tok = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: decryptToken(refreshTokenEnc),
    });
    if (!tok.refresh_token) throw new Error("Renovação sem refresh token novo.");
    await gravarRenovacao(company, {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresInSeconds: tok.expires_in,
      scope: tok.scope ?? null,
    });
    return tok.access_token;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await registrarErroConexao(company, msg).catch(() => undefined);
    throw error;
  }
}

/** Access token válido da empresa (renova sozinho, com trava contra renovação dupla). */
export async function getMlAccessToken(company: MlCompany): Promise<string> {
  const conexao = await getConexao(company);
  if (!conexao) throw new Error("Conta do Mercado Livre não conectada.");
  if (aindaValido(conexao.expires_at)) return decryptToken(conexao.access_token_enc);

  const refreshEnc = await travarRenovacao(company);
  if (refreshEnc) return renovar(company, refreshEnc);

  // Outra instância está renovando: espera o token novo aparecer (até ~12 s).
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const atual = await getConexao(company);
    if (atual && aindaValido(atual.expires_at)) return decryptToken(atual.access_token_enc);
  }
  throw new Error("Renovação do token do Mercado Livre demorou demais; tente de novo.");
}

/** GET autenticado na API do ML. */
export async function mlGet<T>(company: MlCompany, path: string): Promise<T> {
  const token = await getMlAccessToken(company);
  const res = await fetch(`${ML_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Mercado Livre ${path}: ${await lerErro(res)}`);
  return (await res.json()) as T;
}

/** Testa a conexão de ponta a ponta (renova o token se preciso e lê a conta). */
export async function testarConexao(company: MlCompany): Promise<MlUserMe> {
  return mlGet<MlUserMe>(company, "/users/me");
}
