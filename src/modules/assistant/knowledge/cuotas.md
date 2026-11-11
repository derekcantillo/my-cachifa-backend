---
topic: cuotas
title: Planes de cuotas (compras diferidas)
always: false
---
## Tipos de plan (siempre en una tarjeta con día de corte y de pago)
- **PURCHASE:** una compra nueva a cuotas. Crea una `FINANCED_PURCHASE` por el monto completo que sube la deuda de la tarjeta, pero **no es gasto**.
- **LEGACY:** una compra que ya venía de antes de usar la app ("va en la 9/24" → 8 cuotas ya facturadas). No mueve el saldo: su deuda ya está en el extracto.
- **REFINANCE:** una ampliación o refinanciación de la deuda. Tampoco mueve el saldo.

## Cuotas
- Cada cuota es **solo capital**: `capital / N`; la última absorbe el redondeo. El calendario se calcula, no se guarda.
- La cuota k se factura en el corte del mes `primer corte + (k − 1)` y vence el día de pago del mes siguiente.
- La tasa es por plan y solo **estima** intereses; los reales llegan en el extracto y se registran aparte.
- Si el plan reconoce sus cuotas, cada una es un gasto en su **fecha de pago**, sin cuenta y con la categoría de la compra. Se registra desde "Fijos por registrar" (una o todas).

## Reglas
- Con cuotas registradas, un plan solo cambia descripción, categoría y tasa, y no se borra.
- Liquidar un plan reconoce de una vez el capital que falta; el pago en sí es una transferencia a la tarjeta.
- Los movimientos de un plan (la compra y las cuotas) solo se manejan desde el plan, no desde Gastos.
