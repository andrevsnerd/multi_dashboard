import type { Metadata } from "next";
import { notFound } from "next/navigation";

import PageLayout from "@/components/layout/PageLayout";
import ProjecaoFinanceiraEmpresas, {
  type EmpresaProjecao,
} from "@/components/projecao-financeira/ProjecaoFinanceiraEmpresas";
import { resolveCompany } from "@/lib/config/company";
import {
  ORCAMENTO_FINANCEIRO,
  anosProjecaoFinanceira,
  perfilProjecao,
} from "@/lib/config/projecao-financeira";

import styles from "../page.module.css";

interface Props {
  params: Promise<{ company: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  return {
    title: company ? `Projeção Financeira | ${company.name}` : "Projeção Financeira",
  };
}

export default async function ProjecaoFinanceiraRoute({ params }: Props) {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  // Uma aba por empresa com budget cadastrado em lib/config/projecao-financeira.ts (Scarf Me
  // e NERD). A da rota abre; as outras só carregam quando clicadas.
  const empresas: EmpresaProjecao[] = Object.keys(ORCAMENTO_FINANCEIRO)
    .map((key) => ({ key, nome: perfilProjecao(key).nome, anos: anosProjecaoFinanceira(key) }))
    .filter((e) => e.anos.length > 0);

  if (!company || !empresas.some((e) => e.key === company.key)) {
    notFound();
  }

  return (
    <PageLayout companyName={company.name}>
      <div className={styles.page}>
        {/* minWidth 0: sem isso as tabelas largas esticam a coluna e a página inteira rola de lado. */}
        <div className={styles.content} style={{ minWidth: 0 }}>
          <ProjecaoFinanceiraEmpresas inicial={company.key} empresas={empresas} />
        </div>
      </div>
    </PageLayout>
  );
}
