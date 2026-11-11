---
topic: anclas
title: Anclas: el saldo del banco
always: true
---
- El ancla de una cuenta es su saldo real según el banco al cierre de un día (o, en una tarjeta, la deuda del extracto a su fecha de corte).
- Se guarda a las 00:00 de Bogotá del día siguiente: todo lo de ese día o antes ya está dentro del saldo del banco y **no** vuelve a mover el saldo.
- Lo anterior al ancla sí cuenta en el ledger y los presupuestos; solo deja de mover el saldo de esa cuenta.
- Mover el ancla nunca toca movimientos, ledger ni presupuestos. Cada cambio queda en el historial de ajustes y se puede revertir, empezando por el más nuevo.
- No hay anclas en fechas futuras.
