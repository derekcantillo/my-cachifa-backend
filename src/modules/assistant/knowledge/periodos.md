---
topic: periodos
title: Períodos financieros
always: true
---
- Un período va de un salario al siguiente: cada movimiento `INCOME` con categoría `SALARY` abre uno nuevo y cierra el anterior el día antes.
- El rango es `[inicio, fin)`: el último día incluido es el anterior al siguiente salario. El período abierto no tiene fin.
- Los días se cuentan en hora de Bogotá (UTC-5): un gasto de las 8 p. m. es de ese día, aunque en UTC ya sea el siguiente.
- Lo registrado antes del primer salario vive en un período "de arranque".
- Presupuestos, ingresos, gastos y el ledger son por período. Mover la fecha de un movimiento puede cambiarlo de período.
