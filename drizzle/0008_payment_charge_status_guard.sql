-- 0008: guarda de transição de estado em payment_charges (P3-SEC-002b). Aditiva: só cria uma função e um trigger;
-- nenhuma linha existente é alterada e o Worker anterior segue funcionando (suas transições já são as permitidas).
-- A aplicação usa CAS, mas um UPDATE direto conseguia reverter `confirmed` -> `pending`. Agora o banco recusa.
--
-- Matriz (espelho de src/domains/donations/state-machine.ts):
--   pending   -> confirmed | failed | cancelled | expired
--   expired   -> confirmed          (Pix pago após a expiração nominal)
--   confirmed -> refunded
--   failed, cancelled, refunded: terminais.
-- Atualizações que não mudam o status (reconciliação de outros campos, confirmed_at, updated_at) passam livres.
--
-- ROLLBACK:
--   DROP TRIGGER IF EXISTS charge_status_guard ON payment_charges;
--   DROP FUNCTION IF EXISTS public.guard_charge_status_transition();

CREATE OR REPLACE FUNCTION public.guard_charge_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  IF (OLD.status = 'pending'   AND NEW.status IN ('confirmed', 'failed', 'cancelled', 'expired'))
  OR (OLD.status = 'expired'   AND NEW.status = 'confirmed')
  OR (OLD.status = 'confirmed' AND NEW.status = 'refunded') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'transição de estado de cobrança não permitida: % -> %', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'charge_status_transition_chk';
END;
$$;

REVOKE ALL ON FUNCTION public.guard_charge_status_transition() FROM PUBLIC;

DROP TRIGGER IF EXISTS charge_status_guard ON payment_charges;
CREATE TRIGGER charge_status_guard BEFORE UPDATE OF status ON payment_charges
  FOR EACH ROW EXECUTE FUNCTION public.guard_charge_status_transition();
