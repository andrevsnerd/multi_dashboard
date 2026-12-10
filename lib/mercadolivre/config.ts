/**
 * Mercado Livre — configuração da aplicação (DevCenter).
 *
 * Módulo ISOLADO do Linx (mesma regra da Amazon): aqui só entram Neon, API do
 * Mercado Livre e, no futuro, o Shopify. Nunca importar `lib/db/connection`,
 * `lib/db/proxy`, repositórios ou serviços do Linx — o ESLint barra.
 *
 * Só a Scarf Me tem conta no ML (usuário SE20261202091457180, criada em 02/12/2026).
 *
 * Env (Vercel + .env.local):
 *   ML_CLIENT_ID      — App ID da aplicação (é o mesmo número do `application_id`
 *                       que vem nas notificações)
 *   ML_CLIENT_SECRET  — Secret Key da aplicação
 *   ML_REDIRECT_URI   — opcional; padrão = <origem>/api/mercadolivre/callback
 */

export const ML_COMPANY = "scarfme" as const;
export type MlCompany = typeof ML_COMPANY;

export const ML_AUTH_URL = "https://auth.mercadolivre.com.br/authorization";
export const ML_API = "https://api.mercadolibre.com";
export const ML_TOKEN_URL = `${ML_API}/oauth/token`;

export const ML_CALLBACK_PATH = "/api/mercadolivre/callback";
export const ML_WEBHOOK_PATH = "/api/mercadolivre/webhook";

/** Endereço público fixo do sistema (o que fica cadastrado no DevCenter). */
export const ML_PUBLIC_ORIGIN = "https://multi-dashboard.vercel.app";

export function isMlCompany(value: unknown): value is MlCompany {
  return value === ML_COMPANY;
}

export interface MlCredentials {
  clientId: string;
  clientSecret: string;
}

export function getMlCredentials(): MlCredentials | null {
  const clientId = process.env.ML_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.ML_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** App ID esperado nas notificações (vazio = ainda não configurado). */
export function getMlAppId(): string {
  return process.env.ML_CLIENT_ID?.trim() ?? "";
}

/**
 * Redirect URI: precisa ser IDÊNTICA à cadastrada no DevCenter, na autorização e na
 * troca do code. Por isso é fixa no domínio público, não deriva do host da requisição
 * (rodando local, o login com o ML continua voltando para a Vercel).
 */
export function getMlRedirectUri(): string {
  return process.env.ML_REDIRECT_URI?.trim() || `${ML_PUBLIC_ORIGIN}${ML_CALLBACK_PATH}`;
}
