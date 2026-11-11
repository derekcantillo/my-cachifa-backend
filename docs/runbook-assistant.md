# Runbook: asistente de IA, fase 1 (lectura y termómetro)

Pasos para poner en producción la fase 1 de `docs/design-ai-assistant.md`: el termómetro
(`GET /assistant/health-score`), el gasto del asistente (`GET /assistant/usage`) y el chat
de solo lectura. **Nada de esta fase escribe en tus datos financieros**: solo agrega dos
tablas nuevas (conversaciones y auditoría).

Probado el 2026-11-08 con `scripts/test-migration-on-copy.sh`, con `ASSISTANT_LLM=fake`:
- La migración se aplica limpia.
- Las 38 respuestas GET de la API son idénticas antes y después (código anterior sin la
  migración frente a código nuevo con ella; sin contar `createdAt`/`updatedAt`).
- Los endpoints del asistente responden y la auditoría guarda solo metadatos.
- Producción quedó igual.

## 0. Lo que tienes que crear en la consola de Anthropic (una sola vez)

En <https://console.anthropic.com>:

1. **Workspace propio** ("Settings → Workspaces → Create"), por ejemplo `cachifa`. Así el
   gasto, los límites y la caché del asistente quedan separados de cualquier otro uso.
2. **Límite de gasto del workspace** ("Limits" del workspace): un poco por encima del tope
   de la app. Por ejemplo, **25 US$/mes** si `ASSISTANT_MONTHLY_BUDGET_USD=20`. Es la
   segunda barrera, por si la app fallara.
3. **Saldo o método de pago** en "Billing". Sin crédito, la API responde error y el chat
   muestra "La IA no está disponible ahora".
4. **API key dentro de ese workspace** ("API keys → Create key", workspace `cachifa`).
   Cópiala una sola vez **directo al `.env`**: nunca en el chat, en un commit ni en un log.
5. **Revisa los términos de datos vigentes**: la retención de las peticiones a la API y si
   se usan para entrenar ("Settings → Privacy" y la política comercial). Es un requisito
   del diseño (H.4) que no se puede comprobar desde el código.
6. Opcional: una alerta de gasto por correo en "Billing", al 50 % del límite del workspace.

Los precios con los que la app calcula su gasto están en
`src/modules/assistant/llm/pricing.ts`, revisados el 2026-11-08 en la página de precios de
Anthropic. Si Anthropic los cambia, hay que actualizar ese archivo.

## 1. Variables del `.env` de producción

Agrégalas al `.env` del laptop (no al repo). `.env.example` tiene la lista con
comentarios.

| Variable | Valor sugerido | Para qué |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | la del paso 0.4 | Sin ella, el chat responde 503 y todo lo demás funciona |
| `ASSISTANT_LLM` | `anthropic` | `fake` responde con un texto fijo, sin red y sin costo (pruebas) |
| `ASSISTANT_MODEL_CHAT` | vacío (= `claude-opus-5-5`) | Modelo del chat. Solo se aceptan modelos con precio en `pricing.ts`; otro valor no deja arrancar la app |
| `ASSISTANT_MODEL_CLASSIFY` / `ASSISTANT_MODEL_EXTRACT` | vacío | Se usarán en las fases 3 y 4 |
| `ASSISTANT_MONTHLY_BUDGET_USD` | `20` | Tope del mes de Bogotá (J.2) |
| `ASSISTANT_DAILY_BUDGET_USD` | `3` | Tope del día de Bogotá (J.2) |
| `ASSISTANT_OWNER_NAMES` | tu nombre completo como lo escriben los bancos, y sus cortes; separados por coma | Se reemplaza por `TITULAR` antes de enviarlo al modelo. Un nombre de 2 o más palabras ya cubre los cortes del tipo "NOMBRE APELL" |
| `ASSISTANT_OWN_PHONES` | tu Nequi y otros números tuyos, separados por coma | → `TEL_PROPIO_n` |
| `ASSISTANT_PRIVATE_NAMES` | otras personas que aparecen en tus movimientos | → `PERSONA_n`. Los deudores de `/loans` ya se tapan solos |
| `WHATSAPP_REPLIES_ENABLED` | `false` | El bot no responde hasta la fase 5. El webhook sigue recibiendo y verificando la firma |

Ya no se usan y se pueden borrar del `.env`: `AI_PROVIDER` y `GEMINI_API_KEY`. Si se
quedan, la app las ignora.

`MY_WA_NUMBER` y el nombre del usuario (`users.name`) también se tapan solos.

## 2. Backup del día

```bash
cd ~/Documents/projects/my-cachifa/my-cachifa-backend
scripts/backup-now.sh           # debe terminar en "✓ backup verified"
```

Copia el archivo fuera del laptop antes de seguir (G.1 de `design-liabilities.md`).

## 3. Desplegar (migración + código)

```bash
docker compose -f docker-compose.prod.yml build app
docker compose -f docker-compose.prod.yml run --rm app pnpm prisma migrate status
#   pendiente: SOLO 20261109035942_add_assistant_audit_and_conversations
docker compose -f docker-compose.prod.yml run --rm app pnpm prisma migrate deploy
docker compose -f docker-compose.prod.yml up -d app
docker compose -f docker-compose.prod.yml logs --since 2m app | grep -i -E "error|assistant" || true
```

La migración es **aditiva**: crea `assistant_conversations` y `assistant_audit_log`, con
llaves foráneas a `users`. No toca ninguna tabla, columna ni enum existente.

## 4. Verificar

```bash
read -rs KEY                                # la API key de Cachifa, sin que quede en el historial
API=http://127.0.0.1:3000/api/v1
H=(-H "X-API-Key: $KEY" -H 'Content-Type: application/json')

curl -s "${H[@]}" $API/assistant/usage | python3 -m json.tool        # llm: "anthropic", gasto 0
curl -s "${H[@]}" $API/assistant/health-score | python3 -m json.tool # nota, banda, confianza
```

Prueba del chat. Cuesta unos centavos de dólar:

```bash
CID=$(curl -s "${H[@]}" -X POST $API/assistant/conversations -d '{}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
curl -s "${H[@]}" -X POST $API/assistant/conversations/$CID/messages \
  -d '{"text":"¿Cómo voy este mes?","context":{"screen":"inicio"}}' | python3 -m json.tool
curl -s "${H[@]}" $API/assistant/usage | python3 -m json.tool        # ya muestra el costo
```

- `POST /assistant/conversations` necesita un cuerpo `{}` cuando se envía
  `Content-Type: application/json`, porque Fastify rechaza un cuerpo JSON vacío.
- En la respuesta del mensaje, `reply.status` debe ser `OK`.
- Si es `UNVERIFIED_FIGURES`, el verificador encontró cifras que no vienen de las
  herramientas: la web las marcará con ⚠.

Revisión de la auditoría (solo metadatos), en solo lectura:

```bash
docker compose -f docker-compose.prod.yml exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select at, action, tool_name, model, input_tokens, output_tokens, cache_read_tokens, cost_micro_usd, stop_reason from assistant_audit_log order by at desc limit 20"'
```

**La caché funciona** si, desde el segundo mensaje de una conversación,
`cache_read_tokens` es mayor que 0. Si se queda en 0, algo cambia el prefijo en cada
petición. Hay que revisarlo antes de seguir: la caché es el ahorro más grande.

## 5. Qué esperar

- **Costo:** con Claude Opus 5.5 y esfuerzo `low`, una pregunta de chat cuesta del orden
  de 0,05 a 0,10 US$. El termómetro no usa el modelo: cuesta 0. Los números reales salen
  en `GET /assistant/usage` y en la auditoría (`cost_micro_usd` = millonésimas de dólar).
- **Topes:**
  - Una llamada solo sale si, aun usando todo su `max_tokens` (8.000), cabe en el tope del
    mes y en el del día.
  - Si no cabe, la API responde **429** con el motivo y la fecha en que se reinicia.
  - Desde el 80 % de cualquiera de los dos topes, `usage.budget.warning` y
    `GET /assistant/usage` traen `warning: true`.
- **Conversaciones:** vencen a los 30 días. Un cron las borra cada noche a las 04:30 de
  Bogotá. La auditoría se conserva.
- **Termómetro:** con pocos datos baja la **confianza** y las métricas sin datos dicen por
  qué.
  - Hoy, por ejemplo: una tarjeta sin cupo configurado deja sin dato el uso del cupo, el
    colchón y los intereses.
  - Anclar las tarjetas y hacer la carga atrasada (`docs/runbook-credit-cards.md`) sube la
    confianza.

## 6. Apagar o deshacer

| Qué | Cómo |
| --- | --- |
| Apagar el chat sin desplegar | Quitar `ANTHROPIC_API_KEY` del `.env` y `docker compose -f docker-compose.prod.yml up -d app`: el chat responde 503 y el termómetro sigue |
| Cortar el gasto ya | Bajar `ASSISTANT_MONTHLY_BUDGET_USD` a `0` y reiniciar `app`; o revocar la key en la consola |
| Borrar las conversaciones | Se borran solas a los 30 días; antes, solo restaurando o con SQL (no hay endpoint en esta fase) |
| Volver al código anterior | Desplegar el commit anterior. Las dos tablas nuevas no estorban al código viejo |
| Todo | Restaurar el backup del paso 2 (`DEPLOY.md` §5.7) |

## 7. Si algo falla

| Síntoma | Causa probable |
| --- | --- |
| La app no arranca: `"ASSISTANT_MODEL_CHAT" must be one of …` | El modelo no está en `pricing.ts` |
| Chat 503 "El asistente no está configurado" | Falta `ANTHROPIC_API_KEY` |
| Chat 503 "La IA no está disponible ahora" | Anthropic no respondió: red, saldo, key revocada o límite del workspace. `error_code` en la auditoría (`AUTH`, `RATE_LIMIT`, `HTTP_5xx`, `TIMEOUT`) |
| Chat 429 "Llegaste al tope…" | Tope de la app; se reinicia el día 1 o al día siguiente |
| 429 sin ese texto | El límite de 10 peticiones por minuto de `/assistant/*` |
| Chat 409 "Esta conversación ya es muy larga" | 40 mensajes: abrir otra conversación |

---

# Fase 2a: propuestas de movimientos, aprobar, aplicar y deshacer

Agrega al asistente cuatro herramientas de **propuesta** (crear, transferir —también pago de tarjeta—, editar y borrar un movimiento) y el motor que las aplica. Nada se aplica solo: el modelo solo agrega propuestas a un lote borrador; tú aprobas o rechazas cada una; "aplicar" es una llamada aparte.

Migración nueva: `20261109120000_add_assistant_batches_and_proposals` (aditiva: `assistant_batches`, `assistant_proposals` y tres enums). Probada con `scripts/test-migration-on-copy.sh`; **no está aplicada en producción**.

## Pasos de despliegue

1. **Backup del día:** `scripts/backup-now.sh`. Ahora deja además `~/cachifa-backups/status/last-verified.json` (legible, sin dumps al lado). Ese archivo es el que ve el contenedor.
2. **El `docker-compose.prod.yml` cambió:** el contenedor `app` monta, en solo lectura, el volumen de estado del servicio `backup` (`/backup-status`) y la carpeta `~/cachifa-backups/status` (`/backup-marker`; otra ruta con `BACKUP_MARKER_DIR` en el `.env`). Como cambia el contenedor, hay que recrearlo (`up -d app`). Los dumps no se montan.
3. Desplegar como en la fase 1 (`build app`, `migrate status`: pendiente solo `20261109120000_…`, `migrate deploy`, `up -d app`).
4. Variables nuevas (opcionales): `ASSISTANT_BACKUP_MARKER_DIR` (por defecto `/backup-marker`) y `ASSISTANT_BACKUP_STATUS_DIR` (`/backup-status`): dónde ve el contenedor esos montajes.

## Cómo se usa (API)

| Método y ruta | Qué hace |
| --- | --- |
| `GET /assistant/batches?limit=` | Lotes, el más nuevo primero, con el conteo de propuestas por estado |
| `GET /assistant/batches/:id` | El lote con sus propuestas (cuerpo, vista previa del saldo y presupuesto, estado, error) |
| `PATCH /assistant/proposals/:id` | `{ "status": "APPROVED" \| "REJECTED" }`. El primero mueve el lote de `DRAFT` a `IN_REVIEW` |
| `POST /assistant/batches/:id/apply` | `{ "confirm": true }`. Aplica las aprobadas. Exige el respaldo de hoy (409 con el comando si falta) |
| `POST /assistant/batches/:id/rollback` | Cuerpo `{}`. Deshace el lote del más nuevo al más viejo; no exige respaldo |

- Con `Content-Type: application/json` los `POST` sin datos necesitan cuerpo `{}` (Fastify rechaza uno vacío).
- Aplicar va en grupos de 25: tras cada grupo compara el saldo real de las cuentas tocadas con el esperado. Si no cuadra, o si una propuesta falla, se detiene: el lote queda `PARTIALLY_APPLIED` (o `FAILED` si no se aplicó nada) y lo aplicado se puede deshacer.
- Si un movimiento que una propuesta edita o borra cambió después de proponerla, no se aplica nada: esas propuestas vuelven a `PENDING` con una nota y el lote sigue en revisión.
- Deshacer se detiene en el primer conflicto (`REVERT_CONFLICT`: editaste el movimiento después). Arregla a mano (o borra el movimiento) y vuelve a llamar a `rollback`: retoma donde quedó. Lo que ya no existe cuenta como deshecho.
- Un borrador sin revisar vence a los 7 días. Un lote tiene máximo 300 propuestas.

## Verificar el respaldo

```bash
docker compose -f docker-compose.prod.yml exec app ls /backup-marker /backup-status
docker compose -f docker-compose.prod.yml exec app cat /backup-marker/last-verified.json   # "day" de hoy (Bogotá)
```

Vale cualquiera de los dos: la marca de `backup-now.sh` con el día de hoy, o un `lastSuccessAt` de hoy en `last_backup.json` del servicio de respaldo.

---

# Fase 2b: más tipos de propuesta

Sin migración nueva. Se despliega como cualquier cambio de código (`build app`, `up -d app`).

- **Límites:** listar, ver, aprobar, `approve-all`, aplicar y deshacer lotes: 60/min. El chat y el resto de `/assistant/*`: 10/min.
- **`POST /assistant/batches/:id/approve-all`** (cuerpo `{}`): aprueba todo lo `PENDING`, salvo lo que quedó obsoleto.
- **Tipos nuevos** (herramienta → tipo): `propose_create_institution` / `propose_rename_institution`, `propose_create_account` / `propose_update_account`, `propose_anchor_account` (`ANCHOR_ACCOUNT`, se deshace con la reversión de ajustes), `propose_create_recurring_expense` / `propose_update_recurring_expense` (incluye activar/desactivar), `propose_installment_plan` / `propose_register_installment`, `propose_loan_repayment`, `propose_create_goal` / `propose_update_goal` / `propose_goal_contribution`, `propose_budget_rules` (porcentaje o `null` para borrar la regla).
- **Endpoint nuevo:** `DELETE /goals/:id/contributions/:contributionId` (deshace un aporte; aditivo para la web).
- **Nunca:** borrar una cuenta (solo se deshace una cuenta que creó el asistente, y solo si nada la usa) ni tocar `/settings`.
