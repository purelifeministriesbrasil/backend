import { createPixSchema } from "../../schemas/index.js";
import { guardRequest, readIdempotencyKey } from "../../infrastructure/security/request-guards.js";
import { createPixCharge, type CreatePixDeps } from "../../application/usecases/create-pix-charge.js";
import {
  clientIp,
  internalError,
  json,
  missingIdempotencyKey,
  NO_STORE,
  readJson,
  turnstileFailed,
  validationFailed,
  type TurnstileVerifier,
  logUseCaseFailure,
} from "../http.js";

const MAX_BYTES = 4096;

export async function handleCreatePix(
  request: Request,
  env: { PUBLIC_SITE_ORIGIN: string },
  deps: { turnstile: TurnstileVerifier; donations: () => CreatePixDeps }
): Promise<Response> {
  const guard = guardRequest(request, env.PUBLIC_SITE_ORIGIN, { maxBytes: MAX_BYTES, accept: ["application/json"] });
  if (guard) return guard;

  const idempotencyKey = readIdempotencyKey(request);
  if (!idempotencyKey) return missingIdempotencyKey();

  const read = await readJson(request, MAX_BYTES);
  if (read instanceof Response) return read;

  const parsed = createPixSchema.safeParse(read.body);
  if (!parsed.success) return validationFailed(parsed.error);

  if (!(await deps.turnstile.verify(parsed.data.turnstileToken, clientIp(request)))) return turnstileFailed();

  const result = await createPixCharge(parsed.data, idempotencyKey, deps.donations());
  if (result.ok) return json(200, result.value);
  logUseCaseFailure("create-pix", result);

  switch (result.error) {
    case "idempotency_conflict":
      return json(409, { error: result.error, message: "Recarregue a página e gere uma nova doação." });
    case "charge_in_progress":
      // A mesma Idempotency-Key deve ser reenviada: a criação da cobrança está em andamento em outra requisição.
      return new Response(
        JSON.stringify({ error: result.error, message: "Sua doação está sendo preparada. Tente novamente em instantes." }),
        { status: 409, headers: { ...NO_STORE, "Retry-After": "2" } }
      );
    case "gateway_rejected":
      return json(502, {
        error: result.error,
        message: "O provedor de pagamento recusou a cobrança. Tente outro valor ou mais tarde.",
      });
    case "gateway_unavailable":
      return json(503, {
        error: result.error,
        message: "O provedor de pagamento está indisponível no momento. Tente novamente em instantes.",
      });
    default:
      return internalError();
  }
}
