# Runbook: tarjetas y planes de cuotas en producción

Pasos para poner las tarjetas reales (TC VISA Bancolombia y TC Davivienda) al día con los
pasos 4 y 5 de `docs/design-liabilities.md`. Todo se hace **por la API**, nunca por SQL,
y cada paso se puede deshacer. Probado en una copia de producción con
`scripts/test-migration-on-copy.sh` (2026-11-04; `scripts/catchup` el 2026-11-05, con datos
sintéticos).

**Si vas a cargar los movimientos atrasados de octubre y noviembre**, sigue primero la
sección [Carga atrasada](#carga-atrasada): dice en qué orden van estos pasos.

Estado de producción al 2026-11-04: migraciones de los pasos 3 y 4 aplicadas; la del
paso 5 (`20261104223833_add_installment_plans`) pendiente; la TC VISA todavía **sin
anclar** y la TC Davivienda sin crear; el período abierto es "29 sep 2026 – en curso"
(el salario de octubre no está registrado).

## 0. Variables de la terminal

```bash
cd ~/Documents/projects/my-cachifa/my-cachifa-backend
read -rs KEY                                # la API key, sin que quede en el historial
API=http://127.0.0.1:3000/api/v1
H=(-H "X-API-Key: $KEY" -H 'Content-Type: application/json')
```

## 1. Backup del día (G.1)

```bash
scripts/backup-now.sh           # dump de solo lectura, verificado y restaurado en la base de descarte
```

Debe terminar en `✓ backup verified`. **Copia el archivo fuera del laptop** antes de seguir.

## 2. Desplegar el paso 5 (migración + código)

```bash
docker compose -f docker-compose.prod.yml build app
docker compose -f docker-compose.prod.yml run --rm app pnpm prisma migrate status
#   pendiente: SOLO 20261104223833_add_installment_plans
docker compose -f docker-compose.prod.yml run --rm app pnpm prisma migrate deploy
docker compose -f docker-compose.prod.yml up -d app
curl -s $API/health
```

## 3. Anclar las tarjetas (paso 4), si no se ha hecho

```bash
curl -s "${H[@]}" $API/net-worth > /tmp/nw-antes.json
VISA=$(curl -s "${H[@]}" $API/accounts | jq -r '.[] | select(.name=="TC VISA Clásica") | .id')
AHORROS=$(curl -s "${H[@]}" $API/accounts | jq -r '.[] | select(.name=="Ahorros Bancolombia") | .id')

# TC VISA: guarda adjustment.id para poder revertir
curl -s "${H[@]}" -X POST $API/accounts/$VISA/statement-balance \
  -d '{"cutDate":"2026-10-31","totalDebt":4539024,"creditLimit":4300000}' | jq '{adj: .adjustment.id, tarjeta: .account.creditCard}'
curl -s "${H[@]}" -X PATCH $API/accounts/$VISA -d '{"statementDay":31,"paymentDueDay":17,"defaultMonthlyRate":2.1155}'

# TC Davivienda: cuenta nueva (con la entidad, si la creaste en "Mis productos")
DAV=$(curl -s "${H[@]}" -X POST $API/accounts -d '{"name":"TC Davivienda","type":"CREDIT_CARD"}' | jq -r .id)
curl -s "${H[@]}" -X POST $API/accounts/$DAV/statement-balance \
  -d '{"cutDate":"2026-10-29","totalDebt":4670990,"creditLimit":11500000}' | jq '.account.creditCard'
curl -s "${H[@]}" -X PATCH $API/accounts/$DAV -d '{"statementDay":29,"paymentDueDay":15}'
```

Esperado: VISA deuda 4.539.024 / disponible 0 / sobrecupo 239.024; Davivienda
4.670.990 / 6.829.010 / 0; el patrimonio baja 9.210.014. Si ya existe la TC Davivienda,
toma su id con `jq '.[] | select(.name=="TC Davivienda") | .id'` en lugar de crearla.

## 4. Registrar los planes reales

Ningún plan de estos crea transacción ni cambia el saldo de la tarjeta: su deuda ya está
dentro del ancla (`LEGACY` y `REFINANCE`). Solo agregan el calendario y, si cuentan como
gasto, la cuota de cada mes en el presupuesto.

Cómo leer "va en la k/N" del extracto: `billedBeforeTracking = k − 1` (las ya pagadas) y
`firstStatementDate` = cualquier día del mes que facturó la cuota 1 (el corte de la cuota
k menos k − 1 meses). Así la cuota k queda pendiente para el pago de este mes.

**TC VISA: con `pnpm catchup plans`** y el archivo `../import/import-visa-planes.json` (14
planes del extracto del 31/10: 13 `LEGACY` y la ampliación de plazo `REFINANCE`). La
versión anterior de este runbook tenía un plan "Suscripción" inventado y le faltaban 12:
no uses esas llamadas. El script compara cada plan con el extracto (cuota en la que va y
saldo, con 1 peso de tolerancia) usando el mismo calendario del backend, y si uno no
cuadra no crea ninguno. No duplica planes (misma descripción, principal y `startDate`).

```bash
export CATCHUP_API_KEY="$KEY"     # o déjala sin definir y el script la pide sin mostrarla
pnpm catchup plans --file ../import/import-visa-planes.json --card-id "$VISA"          # prueba
pnpm catchup plans --file ../import/import-visa-planes.json --card-id "$VISA" --apply  # escribe "aplicar"
#   al final: remainingInstallmentPrincipal de la VISA ≈ 3.505.287,12 (± 1) y las cuotas pendientes
```

`--apply` exige el respaldo de hoy (la marca `~/cachifa-backups/last-verified.json` que deja
`scripts/backup-now.sh`) y deja los ids en `../import/created-<fecha>.json`.

**TC Davivienda: el celular, a mano** (6.999.000 a 24 cuotas al 0 %, comprado el
15/02/2026, la 9/24 en el corte del 29/10):

```bash
curl -s "${H[@]}" -X POST $API/installment-plans -d "{
  \"accountId\":\"$DAV\",\"kind\":\"LEGACY\",\"description\":\"Celular\",\"category\":\"PERSONAL\",
  \"principal\":6999000,\"installmentCount\":24,\"monthlyRate\":0,
  \"startDate\":\"2026-02-15\",\"firstStatementDate\":\"2026-02-28\",\"billedBeforeTracking\":8}" \
  | jq '{id, installmentAmount, currentInstallment, remainingPrincipal}'
#   esperado: 291625, 9, 4374375 (el banco dice 4.374.374: un peso de su redondeo)
```

Revisión: `curl -s "${H[@]}" $API/accounts | jq '.[] | select(.type=="CREDIT_CARD") | {name, currentBalance, creditCard}'`.
El saldo y la deuda de las tarjetas **no cambian**; solo aparecen `activePlans` y
`remainingInstallmentPrincipal`.

Para corregir un plan mientras no tenga cuotas registradas: `PATCH /installment-plans/:id`
con lo que cambie, o `DELETE /installment-plans/:id` y crearlo de nuevo. Lo creado por
`catchup plans` se deshace con `pnpm catchup rollback --log ../import/created-<fecha>.json --apply`.

## 5. Gastos fijos de la Davivienda

El pago real de la Davivienda (296.615) es la cuota del celular (291.625) más el seguro
(4.990). La cuota ya la cuenta el plan, así que el gasto fijo "Deuda celular" (297.615)
se **desactiva** (no se borra: conserva su historial) y el seguro pasa a ser su propio gasto fijo.

```bash
DEUDA=$(curl -s "${H[@]}" $API/recurring-expenses | jq -r '.[] | select(.name=="Deuda celular") | .id')
curl -s "${H[@]}" -X PATCH $API/recurring-expenses/$DEUDA -d '{"active":false}' | jq '{name, active}'
curl -s "${H[@]}" -X POST $API/recurring-expenses \
  -d '{"name":"Seguro TC Davivienda","category":"OTHER","estimatedAmount":4990,"isAmountFixed":true,"dayOfMonth":29}' | jq
```

Al registrar el seguro cada mes desde "Fijos por registrar", elige **TC Davivienda** como
cuenta: es un cargo de la tarjeta y sube su deuda, como la cuota de manejo (B.7).

## 6. Cada mes

1. **Salario:** registra el del período (el de octubre, del 29/10, entra con la carga
   atrasada). Las cuotas que vencen el 15 y el 17 de noviembre caen en el período que abre
   ese salario.
2. **Cuotas:** `GET /installment-plans/pending` muestra las del período ("Cuotas de
   tarjeta"). Cuando pagues, `POST /installment-plans/pending/register` (o
   `POST /installment-plans/:id/installments/:n` una por una). Cada una queda como gasto
   sin cuenta, con la categoría de la compra, en su fecha de pago.
3. **Pago de la tarjeta:** es una `TRANSFER` Ahorros → tarjeta por lo que pagues (la
   "Pagar tarjeta" de la web). No es gasto: el gasto son las cuotas, los intereses y los cargos.
4. **Intereses del extracto:** un `EXPENSE` con la tarjeta, categoría `DEBT`, fecha de corte.
5. **Compras nuevas a cuotas** (después del ancla): `POST /installment-plans` con
   `"kind":"PURCHASE"`. Sube la deuda completa ese día; el gasto llega cuota a cuota.

```bash
curl -s "${H[@]}" "$API/installment-plans/pending" | jq '.[] | {description, n: "\(.number)/\(.installmentCount)", dueDate, principal, accountName}'
curl -s "${H[@]}" -X POST $API/installment-plans/pending/register -d '{}' | jq '.[] | {description, number, principal}'
```

## 7. Deshacer

| Qué | Cómo |
| --- | --- |
| Una cuota registrada | `DELETE /installment-plans/:id/installments/:n` |
| Un plan (sin cuotas registradas) | `DELETE /installment-plans/:id` |
| Una liquidación | `DELETE /installment-plans/:id/settle` |
| El ancla de una tarjeta | `POST /accounts/:id/balance-adjustments/:adjustmentId/revert` |
| El gasto fijo "Deuda celular" | `PATCH /recurring-expenses/:id` con `{"active":true}` |
| Lo que creó `scripts/catchup` | `pnpm catchup rollback --log ../import/created-<fecha>.json --apply` (borra en orden inverso; sin `--apply` solo lista) |
| Todo | Restaurar el backup del paso 1 (`DEPLOY.md` §5.7) |

Revisión de solo lectura de las anclas:
`docker compose -f docker-compose.prod.yml exec -T postgres psql -U postgres -d cachifa_db -v ON_ERROR_STOP=1 < scripts/verify-card-anchor.sql`.

## Carga atrasada

Para cargar los movimientos de Ahorros Bancolombia del 1/10 al 3/11 y los planes de la VISA.
Los archivos están **fuera de los repos**, en `../import/` (`import-ahorros-bancolombia.json`
e `import-visa-planes.json`): no los copies a ningún repo. `scripts/catchup` solo habla con
la API (nunca con la base), es una prueba si no le pasas `--apply`, y con `--apply` pide
escribir "aplicar" y exige el respaldo de hoy.

Orden:

1. **Respaldo.** `scripts/backup-now.sh` el mismo día (deja la marca que pide `--apply`) y
   copia el archivo fuera del laptop.
2. **Desplegar** el paso 5 (§2).
3. **Anclar.** Las tarjetas (§3) y Ahorros Bancolombia al saldo del banco del 31/10
   (`meta.anchor` del archivo): así lo del 31/10 o antes no mueve su saldo y lo del 1 al 3/11 sí.

   ```bash
   curl -s "${H[@]}" -X POST $API/accounts/$AHORROS/statement-balance \
     -d '{"date":"2026-10-31","balance":14059869.59}' | jq '{antes: .adjustment.balanceBefore, despues: .adjustment.balanceAfter}'
   ```

4. **Salario.** El de octubre (29/10) abre el período nuevo: `catchup movements` lo crea
   primero, en un lote propio, antes que el resto. No lo registres a mano.
5. **Importar** los movimientos (las filas con `hold` se listan y no se cargan; los pagos a
   la VISA entran como `TRANSFER` Ahorros → VISA):

   ```bash
   export CATCHUP_API_KEY="$KEY"
   pnpm catchup movements --file ../import/import-ahorros-bancolombia.json --account-id "$AHORROS" --visa-id "$VISA"
   pnpm catchup movements --file ../import/import-ahorros-bancolombia.json --account-id "$AHORROS" --visa-id "$VISA" --apply
   ```

   La prueba empareja contra lo que la cuenta ya tiene (mismo sentido, mismo monto, ±1 día)
   y muestra nuevas, ya existentes y ambiguas; con ambiguas no aplica. `--apply` crea en
   lotes de 25 y revisa el saldo tras cada lote (los lotes hasta el 31/10 no deben moverlo);
   si no cuadra, se detiene y dice cuál. Al final compara con `meta.expectedBalance3Nov` y
   muestra los totales por período. Volver a correrlo no duplica nada. La descripción del
   banco y la referencia quedan en `../import/created-<fecha>.json`, junto a cada id (la API
   no tiene un campo de notas).
6. **Planes** (§4): `catchup plans` para la VISA y el celular de la Davivienda a mano; después
   los gastos fijos de la Davivienda (§5).
7. **Cuotas.** `GET /installment-plans/pending` y, cuando pagues, "Registrar todas" (§6).

Si algo sale mal: `pnpm catchup rollback --log ../import/created-<fecha>.json` (prueba) y con
`--apply` borra por la API lo creado, del más nuevo al más viejo. El último recurso es el
respaldo del paso 1.
