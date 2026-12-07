import type { Metadata } from "next";
import { notFound } from "next/navigation";

import PageLayout from "@/components/layout/PageLayout";
import FurtoPendenteDetalhe from "@/components/romaneios/FurtoPendenteDetalhe";
import { resolveCompany } from "@/lib/config/company";

import styles from "../../../page.module.css";

interface FurtoDetalheRouteProps {
  params: Promise<{ company: string; id: string }>;
}

export async function generateMetadata({ params }: FurtoDetalheRouteProps): Promise<Metadata> {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  return { title: company ? `Saída por furto | ${company.name}` : "Saída por furto" };
}

/** Sub-rota de Romaneios: herda a permissão da página-mãe. */
export default async function FurtoDetalheRoute({ params }: FurtoDetalheRouteProps) {
  const { company: companySlug, id } = await params;
  const company = resolveCompany(companySlug);
  if (!company || !id) {
    notFound();
  }

  return (
    <PageLayout companyName={company.name}>
      <div className={styles.page}>
        <div className={styles.content}>
          <FurtoPendenteDetalhe companySlug={companySlug} id={id} />
        </div>
      </div>
    </PageLayout>
  );
}
