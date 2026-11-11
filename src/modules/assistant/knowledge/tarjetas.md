---
topic: tarjetas
title: Tarjetas de crédito
always: false
---
## Saldo y deuda
- Una tarjeta **configurada** (con cupo) guarda la deuda como saldo negativo: `deuda = max(0, −saldo)`.
- `disponible = max(0, cupo − deuda)` (nunca negativo) y `sobrecupo = max(0, deuda − cupo)`.
- Un saldo positivo es saldo a favor.
- Sin cupo, la tarjeta está "sin configurar": su saldo no es confiable y queda fuera del patrimonio. Se configura con el extracto (ancla con fecha de corte, deuda y cupo), no poniendo el cupo a mano.

## Corte y pago
- `statementDay` es el día de corte y `paymentDueDay` el de pago (1-31; 31 = último día del mes). El pago de un corte es en el mes siguiente.
- La tasa mensual de la tarjeta solo sirve para estimar intereses; la efectiva anual se calcula de ella.

## Movimientos
- Una compra de contado con la tarjeta es un `EXPENSE` con la tarjeta: sube la deuda y es gasto.
- Pagar la tarjeta es una `TRANSFER` desde una cuenta hacia la tarjeta: baja la deuda y no es gasto.
- Los intereses y la cuota de manejo reales se registran como `EXPENSE` con la tarjeta y las etiquetas `interes` o `cuota-manejo`.
- La deuda total de un extracto incluye lo facturado y el capital de cuotas que falta por facturar.

## Patrimonio
- Patrimonio = saldo de cuentas (sin tarjetas) + saldos a favor + por cobrar de préstamos − deuda de tarjetas configuradas. El disponible de las tarjetas es solo informativo.
