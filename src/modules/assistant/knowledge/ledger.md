---
topic: ledger
title: Ledger del período (apertura, ingresos, gastos, cierre)
always: false
---
## Qué es
El ledger es el saldo rodante de cada período, estilo "lo que sobra pasa al siguiente":

`cierre = apertura + ingresos − gastos − ahorro en metas`

- **Apertura:** el cierre del período anterior (el rollover).
- **Ingresos:** todo `INCOME` del período, salario incluido. No entran los abonos a préstamos.
- **Gastos:** `EXPENSE` y `DEBT_PAYMENT` del período, incluidas las cuotas de tarjeta reconocidas. No entran las transferencias, las compras a cuotas (`FINANCED_PURCHASE`) ni los préstamos.
- **Ahorro:** los aportes a metas con fecha en el período.

## Cómo se mantiene
- Es un dato derivado: la fuente son los movimientos y los aportes.
- Un cambio en un período viejo se propaga hacia adelante (recálculo en cascada): cambia el cierre y con él la apertura de todos los siguientes.
- "Disponible para gastar" es hoy igual al cierre.

## Lo que no es
- No es el saldo de las cuentas: el ledger cuenta lo que pasó en el período; el saldo de una cuenta sale de su ancla y sus movimientos.
