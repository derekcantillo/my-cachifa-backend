# CLAUDE.md — my-cachifa-backend

API de **Cachifa**, finanzas personales de un solo usuario (Derek). La consumen `my-cashifa-web` (activa) y `MyCachifaMobile` (en pausa). Repos hermanos dentro de `my-cachifa/` (la raíz no es repo git). Historia por paso y detalle de cada feature: `docs/history.md` (copia íntegra del CLAUDE.md anterior).

## Comandos
- `pnpm install` · `pnpm start:dev` · `pnpm build` · `pnpm lint` (**trae `--fix`**, cubre `scripts/`) · `pnpm test` (specs en `src/` y `scripts/`) · `pnpm test:e2e` (solo `/health`) · `npx tsc --noEmit`.
- ⚠️ **No existe base de desarrollo:** `localhost:5432`, `DATABASE_URL_LOCAL` y `docker-compose.yml` apuntan a **producción**. `prisma.config.ts` + `prisma/real-db-guard.ts` niegan todo comando Prisma que escribe (`migrate dev|deploy|reset|resolve`, `db push|execute|seed`, `pnpm prisma:migrate`, seed) contra esa base salvo `ALLOW_MIGRATE_REAL_DB=1` (`DEPLOY.md` §4.1). No lo esquives.
- **Probar una migración:** `scripts/test-migration-on-copy.sh [-- cmd]` (copia desechable en `:55432`, API en `:3001` con key aleatoria; `-- cmd` recibe `COPY_API_URL/KEY`, `COPY_DATABASE_URL`, `COPY_API_LOG`; comprueba que producción quedó igual). Leer producción exige permiso explícito de Derek.
- `pnpm catchup movements|plans|rollback` (`scripts/catchup/`): carga atrasada solo por la API HTTP; prueba por defecto, `--apply` exige el respaldo de hoy (`~/cachifa-backups/last-verified.json`, de `scripts/backup-now.sh`). Los archivos reales viven en `../import/`: **nunca** a un repo ni a tests. Orden: `docs/runbook-credit-cards.md`.

## Stack y estructura
NestJS 11 + Fastify, TS strict, Prisma 6, PostgreSQL 16, Joi (env en `app.module.ts`), class-validator, `@nestjs/schedule`, `@nestjs/throttler` (60 req/min). IA: solo Anthropic (`src/modules/assistant`). Alias `@modules/*`, `@common/*`, `@config/*`.
- `src/modules/`: accounts, admin, alerts, assistant, budget-rules, budgets, **expenses** (CRUD de transacciones), financial-periods, goals, health, installment-plans, institutions, loans, net-worth, period-ledger, prisma, recurring-expenses, reports, settings, whatsapp. `src/common/`: guards, filters, pipes, `utils/`.
- `prisma/migrations/`: nunca editar una aplicada. `backup/`: servicio `backup`. `scripts/`: backup-now, restore-test, test-migration-on-copy, catchup.
- `main.ts`: prefijo `api/v1` (excluye `webhook`), CORS, `fastify-raw-body` (HMAC de WhatsApp).

## Despliegue y seguridad
- Laptop de Derek, Docker Compose (`docker-compose.prod.yml`: postgres, app, cloudflared, backup) + Cloudflare Tunnel, `https://api.derekcantillo.com/api/v1`. `DEPLOY.md`.
- Backup del día antes de migrar o corregir datos: `scripts/backup-now.sh` (el servicio `backup` aún no tiene rclone). **Sin migración sin backup verificado del mismo día.**
- Todo bajo `api/v1` exige `ApiKeyGuard` salvo `GET /health`; WhatsApp usa HMAC. La API key y tokens solo en `.env`: nunca en chat, commits ni logs.
- Asistente de IA: `docs/design-ai-assistant.md` y `docs/runbook-assistant.md`. Nada de datos reales a tests; los tests usan `FakeLlmClient`. WhatsApp responde solo con `WHATSAPP_REPLIES_ENABLED=true`.

## Reglas de negocio (no cambiar sin preguntar; matices en `docs/history.md`)
- **Períodos:** cada `SALARY` abre un período `[startDate, endDate)`; días en hora Bogotá (UTC-5). `FinancialPeriodService`. `closingBalance` → `openingBalance` siguiente (`recalculateLedgerCascade`).
- **Presupuesto:** `budgetBase = openingBalance + ingresos − gastos fijos`; categoría con gasto fijo → límite = `estimatedAmount`; con `BudgetRule` → `max(0, base) × %`. Cuotas reconocidas cuentan en su fecha de pago.
- `LOAN_GIVEN`/`LOAN_REPAYMENT` no son ingreso ni gasto y solo se manejan desde `/loans`. Aporte por meta: solo `goal-plan.ts`. Ahorro objetivo 30 % (Settings).
- **`TRANSFER`:** una fila con `accountId` (origen) y `toAccountId` (destino), ambas del usuario y distintas; ni gasto ni ingreso; no cambia a/desde otro tipo. Consultas nuevas sin filtro de tipo excluyen `TRANSFER` y `FINANCED_PURCHASE`.
- **Productos:** entidad (`FinancialInstitution`) agrupa cuentas; la tarjeta débito es `hasDebitCard`, no una cuenta (`DEBIT_CARD` solo legado, la API lo rechaza). Una cuenta con movimientos no pasa a/desde `CREDIT_CARD`.
- **Tarjetas:** con `creditLimit` el saldo ≤ 0 es deuda (`debt = max(0,−saldo)`, `available`, `overLimit`); sin cupo está "sin configurar" y fuera de los totales. Primer cupo de una tarjeta con saldo: `POST /accounts/:id/statement-balance`.
- **Ancla (`initialBalance` + `Date`):** `statement-balance` ancla a 00:00 Bogotá del día siguiente; lo del propio día no se cuenta dos veces; sin fechas futuras; cada cambio queda en `account_balance_adjustments` y se revierte (409 si hay uno más nuevo).
- **Planes de cuotas:** cuota = solo capital (`principal/N`), calculada y no guardada; solo `PURCHASE` crea `FINANCED_PURCHASE` (baja saldo, no es gasto); `REFINANCE`/`LEGACY` no tocan saldo. `/transactions` rechaza crear `FINANCED_PURCHASE` y editar filas con `installmentPlanId`.
- `monthYear` y `budgetPeriod` están **deprecados**: no usarlos. Categorías: FOOD, TRANSPORT, ENTERTAINMENT, SERVICES, DEBT, HOUSING, VEHICLE, HEALTH, SAVING, SALARY, CONTINGENCY, LOAN, OTHER, EDUCATION, TAXES, PERSONAL.

## Convenciones
Archivos, código y comentarios en inglés; explicaciones a Derek en español. Commits pequeños (`feat:`/`fix:`/`chore:`), un cambio lógico; sin `push` salvo que Derek lo pida. Decisiones cerradas no se reabren. 

## Estado (2026-11-08)
- Pasos 1–5 de `docs/design-liabilities.md` en `main`; migraciones hasta `20261104223833_add_installment_plans` aplicadas en producción; código del paso 5 por confirmar desplegado.
- **Asistente fases 1 y 2a** en `main`, sin desplegar: termómetro, chat de lectura y propuestas de movimientos que Derek aprueba, aplica (exige respaldo del día) y deshace por lote. Migraciones pendientes `20261109035942_…` y `20261109120000_…`; `docker-compose.prod.yml` monta el respaldo en `app`. Pasos: `docs/runbook-assistant.md`.
- Pendiente: backup remoto (rclone), carga atrasada (`docs/runbook-credit-cards.md`), `prisma/verify-loan-repayment-links.sql`, retirar `monthYear`/`budgetPeriod`, tests de ledger/períodos/budgets. Fase 2: modelo `Debt`.
