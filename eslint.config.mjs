import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Marketplaces (Mercado Livre): isolados do Linx por requisito. Só Neon, API do
  // marketplace e Shopify — nunca a conexão SQL Server do Linx nem as camadas acima dela.
  {
    files: ["lib/mercadolivre/**", "app/api/mercadolivre/**", "components/mercado-livre/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/db/connection", "@/lib/db/proxy", "@/lib/repositories/*", "@/lib/services/*"],
              message: "Módulo de marketplace é isolado do Linx: não importe acesso ao Linx aqui.",
            },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
