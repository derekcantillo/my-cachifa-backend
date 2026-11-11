---
topic: metas
title: Metas de ahorro
always: true
---
- Una meta es plata apartada **dentro** de las cuentas: no es un activo aparte y no suma en el patrimonio.
- Un aporte a una meta no mueve el saldo de ninguna cuenta; cuenta como ahorro en el ledger del período de su fecha (baja lo disponible).
- El aporte mensual que necesita cada meta lo calcula el backend (`plan` en las metas); nunca se recalcula a mano.
- Una meta se completa sola cuando lo ahorrado llega al objetivo. Estados: ACTIVE, PAUSED, COMPLETED.
- El ahorro objetivo general es un % del ingreso (30 % por defecto, en Ajustes).
