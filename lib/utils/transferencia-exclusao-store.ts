/**
 * Persistência das exclusões de sugestão do Controle de Transferências.
 *
 * Neon quando há DATABASE_URL, arquivo JSON em data/ quando não há (dev local sem
 * banco). Dado próprio do dashboard — nada disso existe no Linx.
 *
 * Excluir é soft-delete (`excluido_em`): mantém o histórico e impede que a regra
 * semente (PAULISTA não envia CETIM DE POLIESTER, pedido do dono em 09/12/2026) volte sozinha
 * depois de apagada — o seed usa `seed_key` com ON CONFLICT DO NOTHING.
 */

import { promises as fs } from "fs";
import path from "path";

import { hasPostgres, getNeonSql } from "@/lib/db/neon";
import {
  EXCLUSAO_DIMENSOES,
  type ExclusaoCriterios,
  type ExclusaoPapel,
  type TransferenciaExclusao,
} from "@/lib/utils/transferencia-exclusoes";

const FILE_PATH = path.join(process.cwd(), "data", "transferencia-exclusoes.json");

export interface TransferenciaExclusaoInput {
  filiais: string[];
  papel: ExclusaoPapel;
  criterios: ExclusaoCriterios;
  ativo?: boolean;
  observacao?: string | null;
}

interface SeedRegra extends TransferenciaExclusaoInput {
  seedKey: string;
  companyKey: string;
}

const SEEDS: SeedRegra[] = [
  {
    seedKey: "scarfme-paulista-cetim-poliester-2026-12-09",
    companyKey: "scarfme",
    filiais: ["PAULISTA"],
    papel: "origem",
    criterios: { subgrupo: ["CETIM DE POLIESTER"] },
    observacao: "Paulista não envia cetim de poliéster para outras lojas; continua recebendo (pedido do dono, 09/12/2026).",
  },
];

// ---------------------------------------------------------------------------
// Normalização
// ---------------------------------------------------------------------------

function normCompany(c: string): string {
  return (c || "").trim().toLowerCase();
}

function limparLista(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const s = String(x ?? "").replace(/\s+/g, " ").trim();
    if (s && !out.some((o) => o.toUpperCase() === s.toUpperCase())) out.push(s);
  }
  return out;
}

export function sanitizeInput(raw: unknown): TransferenciaExclusaoInput | string {
  const r = (raw ?? {}) as Record<string, unknown>;
  const filiais = limparLista(r.filiais).map((f) => f.toUpperCase());
  if (filiais.length === 0) return "Escolha pelo menos uma filial.";
  const papel = r.papel === "origem" || r.papel === "destino" ? r.papel : "ambos";
  const criteriosRaw = (r.criterios ?? {}) as Record<string, unknown>;
  const criterios: ExclusaoCriterios = {};
  for (const d of EXCLUSAO_DIMENSOES) {
    const vals = limparLista(criteriosRaw[d.key]);
    if (vals.length) criterios[d.key] = vals;
  }
  const observacao =
    typeof r.observacao === "string" && r.observacao.trim() ? r.observacao.trim().slice(0, 500) : null;
  return {
    filiais,
    papel,
    criterios,
    ativo: r.ativo === undefined ? true : Boolean(r.ativo),
    observacao,
  };
}

// ---------------------------------------------------------------------------
// Neon
// ---------------------------------------------------------------------------

let tableChecked = false;
let ensurePromise: Promise<void> | null = null;

/** CREATE ... IF NOT EXISTS não é atômico: corrida devolve 23505/42P07/42710, que é sucesso. */
function objetoJaExiste(erro: unknown): boolean {
  const code = (erro as { code?: string } | null)?.code;
  return code === "23505" || code === "42P07" || code === "42710";
}

async function ddl(exec: () => Promise<unknown>): Promise<void> {
  try {
    await exec();
  } catch (erro) {
    if (!objetoJaExiste(erro)) throw erro;
  }
}

async function ensureTable(): Promise<void> {
  if (tableChecked) return;
  if (!ensurePromise) {
    ensurePromise = runMigrations()
      .then(() => {
        tableChecked = true;
      })
      .catch((erro) => {
        ensurePromise = null;
        throw erro;
      });
  }
  return ensurePromise;
}

async function runMigrations(): Promise<void> {
  const sql = getNeonSql();
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS transferencia_exclusao (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      filiais JSONB NOT NULL,
      papel TEXT NOT NULL DEFAULT 'ambos',
      criterios JSONB NOT NULL DEFAULT '{}'::jsonb,
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      observacao TEXT,
      seed_key TEXT UNIQUE,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      excluido_em TIMESTAMPTZ,
      excluido_por TEXT
    )
  `);
  await ddl(() => sql`CREATE INDEX IF NOT EXISTS ix_te_company
    ON transferencia_exclusao (company_key) WHERE excluido_em IS NULL`);
  for (const s of SEEDS) {
    await sql`
      INSERT INTO transferencia_exclusao
        (company_key, filiais, papel, criterios, ativo, observacao, seed_key, created_by, updated_by)
      VALUES
        (${s.companyKey}, ${JSON.stringify(s.filiais)}::jsonb, ${s.papel},
         ${JSON.stringify(s.criterios)}::jsonb, TRUE, ${s.observacao ?? null}, ${s.seedKey},
         'sistema', 'sistema')
      ON CONFLICT (seed_key) DO NOTHING
    `;
  }
}

type Row = {
  id: string | number;
  company_key: string;
  filiais: unknown;
  papel: string;
  criterios: unknown;
  ativo: boolean;
  observacao: string | null;
  created_by: string | null;
  created_at: string | Date;
  updated_by: string | null;
  updated_at: string | Date;
};

function parseJson<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

function toIso(v: string | Date): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function mapRow(r: Row): TransferenciaExclusao {
  const papel = r.papel === "origem" || r.papel === "destino" ? r.papel : "ambos";
  return {
    id: Number(r.id),
    companyKey: r.company_key,
    filiais: parseJson<string[]>(r.filiais, []),
    papel,
    criterios: parseJson<ExclusaoCriterios>(r.criterios, {}),
    ativo: Boolean(r.ativo),
    observacao: r.observacao,
    createdBy: r.created_by,
    createdAt: toIso(r.created_at),
    updatedBy: r.updated_by,
    updatedAt: toIso(r.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Arquivo (dev sem banco)
// ---------------------------------------------------------------------------

interface FileShape {
  nextId: number;
  regras: (TransferenciaExclusao & { seedKey?: string; excluidoEm?: string | null })[];
}

async function readFile(): Promise<FileShape> {
  let data: FileShape;
  try {
    data = JSON.parse(await fs.readFile(FILE_PATH, "utf8")) as FileShape;
  } catch {
    data = { nextId: 1, regras: [] };
  }
  let mudou = false;
  for (const s of SEEDS) {
    if (data.regras.some((r) => r.seedKey === s.seedKey)) continue;
    const agora = new Date().toISOString();
    data.regras.push({
      id: data.nextId++,
      companyKey: s.companyKey,
      filiais: s.filiais,
      papel: s.papel,
      criterios: s.criterios,
      ativo: true,
      observacao: s.observacao ?? null,
      createdBy: "sistema",
      createdAt: agora,
      updatedBy: "sistema",
      updatedAt: agora,
      seedKey: s.seedKey,
      excluidoEm: null,
    });
    mudou = true;
  }
  if (mudou) await writeFile(data);
  return data;
}

async function writeFile(data: FileShape): Promise<void> {
  await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
  await fs.writeFile(FILE_PATH, JSON.stringify(data, null, 2), "utf8");
}

function semInterno(r: FileShape["regras"][number]): TransferenciaExclusao {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { seedKey, excluidoEm, ...rest } = r;
  return rest;
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

export async function listExclusoes(companyKey: string): Promise<TransferenciaExclusao[]> {
  const c = normCompany(companyKey);
  if (!hasPostgres()) {
    const data = await readFile();
    return data.regras.filter((r) => r.companyKey === c && !r.excluidoEm).map(semInterno);
  }
  await ensureTable();
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT id, company_key, filiais, papel, criterios, ativo, observacao,
           created_by, created_at, updated_by, updated_at
    FROM transferencia_exclusao
    WHERE company_key = ${c} AND excluido_em IS NULL
    ORDER BY created_at ASC, id ASC
  `) as Row[];
  return rows.map(mapRow);
}

export async function createExclusao(
  companyKey: string,
  input: TransferenciaExclusaoInput,
  username: string
): Promise<TransferenciaExclusao> {
  const c = normCompany(companyKey);
  if (!hasPostgres()) {
    const data = await readFile();
    const agora = new Date().toISOString();
    const regra = {
      id: data.nextId++,
      companyKey: c,
      filiais: input.filiais,
      papel: input.papel,
      criterios: input.criterios,
      ativo: input.ativo ?? true,
      observacao: input.observacao ?? null,
      createdBy: username,
      createdAt: agora,
      updatedBy: username,
      updatedAt: agora,
      excluidoEm: null,
    };
    data.regras.push(regra);
    await writeFile(data);
    return semInterno(regra);
  }
  await ensureTable();
  const sql = getNeonSql();
  const rows = (await sql`
    INSERT INTO transferencia_exclusao
      (company_key, filiais, papel, criterios, ativo, observacao, created_by, updated_by)
    VALUES
      (${c}, ${JSON.stringify(input.filiais)}::jsonb, ${input.papel},
       ${JSON.stringify(input.criterios)}::jsonb, ${input.ativo ?? true},
       ${input.observacao ?? null}, ${username}, ${username})
    RETURNING id, company_key, filiais, papel, criterios, ativo, observacao,
              created_by, created_at, updated_by, updated_at
  `) as Row[];
  return mapRow(rows[0]);
}

export async function updateExclusao(
  companyKey: string,
  id: number,
  input: TransferenciaExclusaoInput,
  username: string
): Promise<TransferenciaExclusao | null> {
  const c = normCompany(companyKey);
  if (!hasPostgres()) {
    const data = await readFile();
    const r = data.regras.find((x) => x.id === id && x.companyKey === c && !x.excluidoEm);
    if (!r) return null;
    Object.assign(r, {
      filiais: input.filiais,
      papel: input.papel,
      criterios: input.criterios,
      ativo: input.ativo ?? r.ativo,
      observacao: input.observacao ?? null,
      updatedBy: username,
      updatedAt: new Date().toISOString(),
    });
    await writeFile(data);
    return semInterno(r);
  }
  await ensureTable();
  const sql = getNeonSql();
  const rows = (await sql`
    UPDATE transferencia_exclusao SET
      filiais = ${JSON.stringify(input.filiais)}::jsonb,
      papel = ${input.papel},
      criterios = ${JSON.stringify(input.criterios)}::jsonb,
      ativo = ${input.ativo ?? true},
      observacao = ${input.observacao ?? null},
      updated_by = ${username},
      updated_at = NOW()
    WHERE id = ${id} AND company_key = ${c} AND excluido_em IS NULL
    RETURNING id, company_key, filiais, papel, criterios, ativo, observacao,
              created_by, created_at, updated_by, updated_at
  `) as Row[];
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function setExclusaoAtiva(
  companyKey: string,
  id: number,
  ativo: boolean,
  username: string
): Promise<TransferenciaExclusao | null> {
  const c = normCompany(companyKey);
  if (!hasPostgres()) {
    const data = await readFile();
    const r = data.regras.find((x) => x.id === id && x.companyKey === c && !x.excluidoEm);
    if (!r) return null;
    r.ativo = ativo;
    r.updatedBy = username;
    r.updatedAt = new Date().toISOString();
    await writeFile(data);
    return semInterno(r);
  }
  await ensureTable();
  const sql = getNeonSql();
  const rows = (await sql`
    UPDATE transferencia_exclusao
    SET ativo = ${ativo}, updated_by = ${username}, updated_at = NOW()
    WHERE id = ${id} AND company_key = ${c} AND excluido_em IS NULL
    RETURNING id, company_key, filiais, papel, criterios, ativo, observacao,
              created_by, created_at, updated_by, updated_at
  `) as Row[];
  return rows[0] ? mapRow(rows[0]) : null;
}

export async function deleteExclusao(
  companyKey: string,
  id: number,
  username: string
): Promise<boolean> {
  const c = normCompany(companyKey);
  if (!hasPostgres()) {
    const data = await readFile();
    const r = data.regras.find((x) => x.id === id && x.companyKey === c && !x.excluidoEm);
    if (!r) return false;
    r.excluidoEm = new Date().toISOString();
    await writeFile(data);
    return true;
  }
  await ensureTable();
  const sql = getNeonSql();
  const rows = (await sql`
    UPDATE transferencia_exclusao
    SET excluido_em = NOW(), excluido_por = ${username}
    WHERE id = ${id} AND company_key = ${c} AND excluido_em IS NULL
    RETURNING id
  `) as Array<{ id: number }>;
  return rows.length > 0;
}
