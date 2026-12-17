/**
 * Persistência da Projeção Financeira.
 *
 *  - projecao_fin_premissas (+ _hist): o que a tela editou por cima da premissa de fábrica
 *    (crescimento, verba de compras, ajuste por linha, linhas manuais do fluxo). Um JSON por
 *    empresa × ano; cada gravação guarda a versão anterior no histórico.
 *  - projecao_fin_fornecedor (+ _import): a planilha "fornecedor-geral" do financeiro. Cada envio
 *    SUBSTITUI o conteúdo da empresa (a planilha é o razão inteiro, enviada todo dia) — numa
 *    transação, então a tela nunca vê metade de um envio.
 *  - projecao_fin_vendas_mes: cache da venda de MÊS FECHADO por linha de compra (a consulta de
 *    ~30 meses custa ~2 min a frio). Mês em curso nunca entra aqui.
 *
 * Neon quando há DATABASE_URL; senão JSON em data/ (o cache de vendas só existe no Neon).
 */

import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";

import { getNeonSql, hasPostgres } from "@/lib/db/neon";

import type {
  CanalLancamento,
  FornecedorMes,
  ImportacaoFornecedor,
  LancamentoFornecedor,
  PremissasProjecao,
} from "./tipos";

const FILE_PATH = path.join(process.cwd(), "data", "projecao-financeira.json");

interface FileShape {
  premissas: { companyKey: string; ano: number; dados: PremissasProjecao; updatedBy: string | null; updatedAt: string }[];
  fornecedor: { companyKey: string; importacao: ImportacaoFornecedor; lancamentos: LancamentoFornecedor[] }[];
  canais?: { companyKey: string; chave: string; canal: CanalLancamento; updatedBy: string | null; updatedAt: string }[];
}

async function readFile(): Promise<FileShape> {
  try {
    const parsed = JSON.parse(await fs.readFile(FILE_PATH, "utf-8")) as Partial<FileShape>;
    return { premissas: parsed.premissas ?? [], fornecedor: parsed.fornecedor ?? [], canais: parsed.canais ?? [] };
  } catch {
    return { premissas: [], fornecedor: [], canais: [] };
  }
}

async function writeFile(data: FileShape) {
  await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
  await fs.writeFile(FILE_PATH, JSON.stringify(data, null, 2), "utf-8");
}

// ───────────────────────── schema ─────────────────────────

let pronto = false;
let ensurePromise: Promise<void> | null = null;

/** Corrida de DDL concorrente: o objeto passou a existir, é sucesso (ver ensure-table-ddl-corrida). */
function objetoJaExiste(erro: unknown): boolean {
  const code = (erro as { code?: string } | null)?.code;
  return code === "23505" || code === "42P07" || code === "42710";
}

async function ddl(exec: () => Promise<unknown>) {
  try {
    await exec();
  } catch (erro) {
    if (!objetoJaExiste(erro)) throw erro;
  }
}

async function ensureTables(): Promise<void> {
  if (pronto) return;
  if (!ensurePromise) {
    ensurePromise = migrar()
      .then(() => {
        pronto = true;
      })
      .catch((erro) => {
        ensurePromise = null;
        throw erro;
      });
  }
  return ensurePromise;
}

async function migrar() {
  const sql = getNeonSql();
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_premissas (
      company_key TEXT NOT NULL,
      ano INTEGER NOT NULL,
      dados JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_key, ano)
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_premissas_hist (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      ano INTEGER NOT NULL,
      dados_anteriores JSONB,
      dados_novos JSONB NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_fornecedor (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      data_caixa DATE NOT NULL,
      data_competencia DATE,
      valor NUMERIC(14, 2) NOT NULL,
      status TEXT NOT NULL,
      classificacao TEXT,
      colecao TEXT,
      descricao TEXT,
      matriz TEXT,
      loja TEXT,
      forma_pgto TEXT
    )
  `);
  await ddl(() => sql`
    CREATE INDEX IF NOT EXISTS projecao_fin_fornecedor_idx ON projecao_fin_fornecedor (company_key, data_caixa)
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_fornecedor_import (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      data_referencia DATE,
      arquivo TEXT,
      linhas INTEGER NOT NULL DEFAULT 0,
      linhas_ignoradas INTEGER NOT NULL DEFAULT 0,
      enviado_por TEXT,
      enviado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Marcação corporativo/varejo feita na tela. Fica FORA de projecao_fin_fornecedor porque
  // aquela tabela é apagada e regravada a cada envio da planilha.
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_fornecedor_canal (
      company_key TEXT NOT NULL,
      chave TEXT NOT NULL,
      canal TEXT NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_key, chave)
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_vendas_mes (
      company_key TEXT NOT NULL,
      ym TEXT NOT NULL,
      dados JSONB NOT NULL,
      gravado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_key, ym)
    )
  `);
}

// ───────────────────────── premissas ─────────────────────────

export async function lerPremissas(
  companyKey: string,
  ano: number
): Promise<{ dados: PremissasProjecao; updatedBy: string | null; updatedAt: string | null }> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT dados, updated_by, updated_at FROM projecao_fin_premissas
      WHERE company_key = ${companyKey} AND ano = ${ano}
    `) as { dados: PremissasProjecao; updated_by: string | null; updated_at: string }[];
    const r = rows[0];
    return {
      dados: r?.dados ?? {},
      updatedBy: r?.updated_by ?? null,
      updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
    };
  }
  const all = await readFile();
  const r = all.premissas.find((p) => p.companyKey === companyKey && p.ano === ano);
  return { dados: r?.dados ?? {}, updatedBy: r?.updatedBy ?? null, updatedAt: r?.updatedAt ?? null };
}

export async function gravarPremissas(
  companyKey: string,
  ano: number,
  dados: PremissasProjecao,
  usuario: string
): Promise<void> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const json = JSON.stringify(dados);
    await sql.transaction([
      sql.query(
        `INSERT INTO projecao_fin_premissas_hist (company_key, ano, dados_anteriores, dados_novos, updated_by)
         SELECT $1, $2, (SELECT dados FROM projecao_fin_premissas WHERE company_key = $1 AND ano = $2), $3::jsonb, $4`,
        [companyKey, ano, json, usuario]
      ),
      sql.query(
        `INSERT INTO projecao_fin_premissas (company_key, ano, dados, updated_by, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW())
         ON CONFLICT (company_key, ano) DO UPDATE SET dados = EXCLUDED.dados,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [companyKey, ano, json, usuario]
      ),
    ]);
    return;
  }
  const all = await readFile();
  const resto = all.premissas.filter((p) => !(p.companyKey === companyKey && p.ano === ano));
  resto.push({ companyKey, ano, dados, updatedBy: usuario, updatedAt: new Date().toISOString() });
  await writeFile({ ...all, premissas: resto });
}

// ───────────────────────── planilha de fornecedores ─────────────────────────

const LOTE = 1000;

export async function substituirLancamentosFornecedor(
  companyKey: string,
  lancamentos: LancamentoFornecedor[],
  meta: Omit<ImportacaoFornecedor, "enviadoEm">
): Promise<void> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const inserts = [];
    for (let i = 0; i < lancamentos.length; i += LOTE) {
      const lote = lancamentos.slice(i, i + LOTE).map((l) => ({
        data_caixa: l.dataCaixa,
        data_competencia: l.dataCompetencia,
        valor: l.valor,
        status: l.status,
        classificacao: l.classificacao,
        colecao: l.colecao,
        descricao: l.descricao,
        matriz: l.matriz,
        loja: l.loja,
        forma_pgto: l.formaPgto,
      }));
      inserts.push(
        sql.query(
          `INSERT INTO projecao_fin_fornecedor (company_key, data_caixa, data_competencia, valor, status,
             classificacao, colecao, descricao, matriz, loja, forma_pgto)
           SELECT $1, x.data_caixa, x.data_competencia, x.valor, x.status, x.classificacao, x.colecao,
             x.descricao, x.matriz, x.loja, x.forma_pgto
           FROM jsonb_to_recordset($2::jsonb) AS x(data_caixa date, data_competencia date, valor numeric,
             status text, classificacao text, colecao text, descricao text, matriz text, loja text,
             forma_pgto text)`,
          [companyKey, JSON.stringify(lote)]
        )
      );
    }
    await sql.transaction([
      sql.query(`DELETE FROM projecao_fin_fornecedor WHERE company_key = $1`, [companyKey]),
      ...inserts,
      sql.query(
        `INSERT INTO projecao_fin_fornecedor_import (company_key, data_referencia, arquivo, linhas,
           linhas_ignoradas, enviado_por)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [companyKey, meta.dataReferencia, meta.arquivo, meta.linhas, meta.linhasIgnoradas, meta.enviadoPor]
      ),
    ]);
    return;
  }
  const all = await readFile();
  const resto = all.fornecedor.filter((f) => f.companyKey !== companyKey);
  resto.push({ companyKey, importacao: { ...meta, enviadoEm: new Date().toISOString() }, lancamentos });
  await writeFile({ ...all, fornecedor: resto });
}

export async function ultimaImportacaoFornecedor(companyKey: string): Promise<ImportacaoFornecedor | null> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT data_referencia, arquivo, linhas, linhas_ignoradas, enviado_por, enviado_em
      FROM projecao_fin_fornecedor_import WHERE company_key = ${companyKey}
      ORDER BY id DESC LIMIT 1
    `) as Record<string, unknown>[];
    const r = rows[0];
    if (!r) return null;
    return {
      dataReferencia: r.data_referencia ? new Date(r.data_referencia as string).toISOString().slice(0, 10) : null,
      arquivo: String(r.arquivo ?? ""),
      linhas: Number(r.linhas) || 0,
      linhasIgnoradas: Number(r.linhas_ignoradas) || 0,
      enviadoPor: (r.enviado_por as string) ?? null,
      enviadoEm: new Date(r.enviado_em as string).toISOString(),
    };
  }
  const all = await readFile();
  return all.fornecedor.find((f) => f.companyKey === companyKey)?.importacao ?? null;
}

/** "acordo salete" e afins: coleção DIVIDA é parcelamento de dívida, não compra. */
export function ehDivida(colecao: string): boolean {
  return colecao.trim().toUpperCase() === "DIVIDA";
}

/** Classificação da planilha é digitada à mão ("salete"/"Salete", "tecido"/"Tecido"). */
export function rotuloClassificacao(v: string): string {
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) return "Sem classificação";
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/** Soma por mês de caixa, entre `de` e `ate` (YYYY-MM, inclusive), já separada pela marcação. */
export async function fornecedorPorMes(companyKey: string, de: string, ate: string): Promise<FornecedorMes[]> {
  // Linha a linha (e não GROUP BY no banco) porque a marcação corporativo/varejo casa pela
  // chave do lançamento, calculada aqui. Um ano tem poucas centenas de linhas.
  const linhas = await lancamentosDoPeriodo(companyKey, de, ate);
  const vazio = () => ({ pago: 0, pendente: 0 });
  const porMes = new Map<string, FornecedorMes>();
  for (const l of linhas) {
    const ym = l.dataCaixa.slice(0, 7);
    let m = porMes.get(ym);
    if (!m) {
      m = {
        ym,
        pago: 0,
        pendente: 0,
        divida: 0,
        porClassificacao: {},
        porCanal: { corporativo: vazio(), varejo: vazio(), semMarcacao: vazio() },
      };
      porMes.set(ym, m);
    }
    if (ehDivida(l.colecao)) {
      m.divida += l.valor;
      continue;
    }
    const campo = l.status === "PAGO" ? "pago" : "pendente";
    m[campo] += l.valor;
    const pc = (m.porClassificacao[rotuloClassificacao(l.classificacao)] ??= vazio());
    pc[campo] += l.valor;
    m.porCanal[l.canal ?? "semMarcacao"][campo] += l.valor;
  }
  return Array.from(porMes.values()).sort((a, b) => a.ym.localeCompare(b.ym));
}

/**
 * Identidade do lançamento entre envios: a planilha não tem id, e cada envio regrava tudo.
 * Usa o que descreve a compra e NÃO muda quando ela é paga — o STATUS fica de fora, senão a
 * marcação sumiria no dia em que o "a pagar" vira "pago". Duas linhas idênticas em tudo
 * dividem a mesma marcação (são indistinguíveis também para quem lê a planilha).
 */
export function chaveLancamento(l: LancamentoFornecedor): string {
  const partes = [
    l.dataCaixa,
    l.dataCompetencia ?? "",
    Math.round(l.valor * 100),
    l.descricao.trim().toUpperCase(),
    l.classificacao.trim().toUpperCase(),
    l.colecao.trim().toUpperCase(),
    l.matriz.trim().toUpperCase(),
    l.loja.trim().toUpperCase(),
  ];
  return createHash("sha1").update(JSON.stringify(partes)).digest("hex").slice(0, 24);
}

async function anexarCanais(companyKey: string, lancs: LancamentoFornecedor[]): Promise<LancamentoFornecedor[]> {
  const comChave = lancs.map((l) => ({ ...l, chave: chaveLancamento(l), canal: null as CanalLancamento | null }));
  if (comChave.length === 0) return comChave;
  const mapa = new Map<string, CanalLancamento>();
  if (hasPostgres()) {
    const sql = getNeonSql();
    const rows = (await sql.query(
      `SELECT chave, canal FROM projecao_fin_fornecedor_canal WHERE company_key = $1 AND chave = ANY($2::text[])`,
      [companyKey, Array.from(new Set(comChave.map((l) => l.chave)))]
    )) as { chave: string; canal: string }[];
    for (const r of rows) if (r.canal === "corporativo" || r.canal === "varejo") mapa.set(r.chave, r.canal);
  } else {
    const all = await readFile();
    for (const c of all.canais ?? []) if (c.companyKey === companyKey) mapa.set(c.chave, c.canal);
  }
  return comChave.map((l) => ({ ...l, canal: mapa.get(l.chave) ?? null }));
}

/** Marca (ou desmarca, com null) o canal de um lançamento. */
export async function gravarCanalLancamento(
  companyKey: string,
  chave: string,
  canal: CanalLancamento | null,
  usuario: string
): Promise<void> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    if (canal === null) {
      await sql`DELETE FROM projecao_fin_fornecedor_canal WHERE company_key = ${companyKey} AND chave = ${chave}`;
    } else {
      await sql`
        INSERT INTO projecao_fin_fornecedor_canal (company_key, chave, canal, updated_by, updated_at)
        VALUES (${companyKey}, ${chave}, ${canal}, ${usuario}, NOW())
        ON CONFLICT (company_key, chave) DO UPDATE SET canal = EXCLUDED.canal,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()
      `;
    }
    return;
  }
  const all = await readFile();
  const canais = (all.canais ?? []).filter((c) => !(c.companyKey === companyKey && c.chave === chave));
  if (canal) canais.push({ companyKey, chave, canal, updatedBy: usuario, updatedAt: new Date().toISOString() });
  await writeFile({ ...all, canais });
}

/** Lançamentos com caixa entre `de` e `ate` (YYYY-MM, inclusive), cada um com chave e marcação. */
async function lancamentosDoPeriodo(companyKey: string, de: string, ate: string): Promise<LancamentoFornecedor[]> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT to_char(data_caixa, 'YYYY-MM-DD') AS data_caixa, to_char(data_competencia, 'YYYY-MM-DD') AS data_competencia,
             valor::float AS valor, status, classificacao, colecao, descricao, matriz, loja, forma_pgto
      FROM projecao_fin_fornecedor
      WHERE company_key = ${companyKey}
        AND data_caixa >= ${`${de}-01`}::date
        AND data_caixa < (${`${ate}-01`}::date + INTERVAL '1 month')
    `) as Record<string, unknown>[];
    return anexarCanais(
      companyKey,
      rows.map((r) => ({
        dataCaixa: String(r.data_caixa),
        dataCompetencia: (r.data_competencia as string) ?? null,
        valor: Number(r.valor) || 0,
        status: r.status === "PAGO" ? ("PAGO" as const) : ("PENDENTE" as const),
        classificacao: String(r.classificacao ?? ""),
        colecao: String(r.colecao ?? ""),
        descricao: String(r.descricao ?? ""),
        matriz: String(r.matriz ?? ""),
        loja: String(r.loja ?? ""),
        formaPgto: String(r.forma_pgto ?? ""),
      }))
    );
  }
  const all = await readFile();
  const lanc = all.fornecedor.find((f) => f.companyKey === companyKey)?.lancamentos ?? [];
  return anexarCanais(
    companyKey,
    lanc.filter((l) => l.dataCaixa.slice(0, 7) >= de && l.dataCaixa.slice(0, 7) <= ate)
  );
}

/** Lançamentos de um mês de caixa (detalhe ao clicar na célula do fluxo), do maior para o menor. */
export async function lancamentosDoMes(companyKey: string, ym: string): Promise<LancamentoFornecedor[]> {
  return (await lancamentosDoPeriodo(companyKey, ym, ym)).sort((x, y) => y.valor - x.valor);
}

// ───────────────────────── cache de venda mensal ─────────────────────────

/** Venda de um mês fechado, compacta: [produto, cor, linha, subgrupo, grade, qtde, custo]. */
export type LinhaVendaCompacta = [string, string, string, string, string, number, number];
export interface VendasMesCompacto {
  pos: LinhaVendaCompacta[];
  ecom: LinhaVendaCompacta[];
}

export async function lerVendasMesCache(companyKey: string, yms: string[]): Promise<Map<string, VendasMesCompacto>> {
  const out = new Map<string, VendasMesCompacto>();
  if (!hasPostgres() || yms.length === 0) return out;
  try {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql.query(
      `SELECT ym, dados FROM projecao_fin_vendas_mes WHERE company_key = $1 AND ym = ANY($2::text[])`,
      [companyKey, yms]
    )) as { ym: string; dados: VendasMesCompacto }[];
    for (const r of rows) out.set(r.ym, r.dados);
  } catch (erro) {
    // Cache é otimização: falhou, consulta o Linx.
    console.error("Projeção financeira: cache de vendas indisponível", erro);
  }
  return out;
}

export async function gravarVendasMesCache(companyKey: string, ym: string, dados: VendasMesCompacto) {
  if (!hasPostgres()) return;
  try {
    await ensureTables();
    const sql = getNeonSql();
    await sql.query(
      `INSERT INTO projecao_fin_vendas_mes (company_key, ym, dados, gravado_em)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (company_key, ym) DO UPDATE SET dados = EXCLUDED.dados, gravado_em = NOW()`,
      [companyKey, ym, JSON.stringify(dados)]
    );
  } catch (erro) {
    console.error("Projeção financeira: falha ao gravar cache de vendas", erro);
  }
}
