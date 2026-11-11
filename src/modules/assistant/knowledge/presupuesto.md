---
topic: presupuesto
title: Presupuesto por categoría
always: false
---
## La base
`base del presupuesto = apertura del período + ingresos del período − gastos fijos`

- Nunca usa el cierre ni resta lo ya gastado.
- Las cuotas de tarjeta que vencen en el período (registradas o no) también se restan de la base.
- Si la base es negativa, los límites por porcentaje quedan en 0 y hay una alerta de déficit.

## El límite de cada categoría (en este orden)
1. **Con gasto fijo activo:** el límite es su monto estimado (más las cuotas de tarjeta de esa categoría).
2. **Con regla de presupuesto:** `max(0, base) × porcentaje / 100`. Una regla al 0 % deja el límite en 0.
3. **Sin ninguna:** el límite manual del período.

## Gastado
- Suma los `EXPENSE` y `DEBT_PAYMENT` de la categoría en el período.
- Una cuota de tarjeta cuenta en su **fecha de pago**, con la categoría de la compra.
- Las transferencias, los préstamos y las compras a cuotas no cuentan.

## Recalcular
- Cambiar reglas o gastos fijos no reescribe los períodos existentes: hay que recalcular el período.
- Las alertas avisan al 70 %, 90 % y 100 % del límite.
