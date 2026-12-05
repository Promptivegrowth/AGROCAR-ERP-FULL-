-- ============================================================================
-- 161: corregir un cobro respeta a qué comprobante pertenecía
-- ============================================================================
--
-- Caso Lea Madai Flores Alanoca (Daniel, 05/12/2026). Venta directa
-- T001-00000335 registrada con 34 bolsas de perro caliente: S/ 533, cobrados
-- en efectivo (R-202612-000338). En la oficina se corrigió a 16:
--   17:00  se edita el documento -> total 362. Los 171 cobrados de más pasan a
--          saldo a favor y se aplican a su deuda más antigua, la B002-2885.
--   17:04  se corrige el cobro a 362. corregir_cobro rearmaba las aplicaciones
--          "en el mismo orden de antes", pero ese orden salía de ORDER BY id,
--          que es un UUID al azar: tocó primero la B002-2885, se llevó los 362
--          y la T001-335 quedó impaga aunque se pagó en el momento.
--
-- Ahora el orden es: primero el comprobante de la propia venta del cobro
-- (cobros.referencia_id = pedido), después los de antes en el orden en que se
-- aplicaron (created_at) y al final los más antiguos.
--
-- Revisadas las otras dos correcciones con varias aplicaciones (R-202610-001113,
-- R-202611-000904): quedaron bien.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.corregir_cobro(p_cobro_id uuid, p_cliente_id uuid, p_efectivo numeric, p_yape numeric, p_plin numeric, p_transferencia numeric, p_nro_operacion text, p_motivo text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quien RECORD;
  v_c RECORD;
  v_total NUMERIC;
  v_resto NUMERIC;
  v_aplicar NUMERIC;
  v_destinos UUID[];
  v_comp RECORD;
  v_antes_aplic JSONB;
  v_cambio_cliente BOOLEAN;
BEGIN
  SELECT * INTO v_quien FROM _cobro_modificable(p_cobro_id, p_motivo, 'corregir');
  SELECT * INTO v_c FROM cobros WHERE id = p_cobro_id;

  IF LEAST(COALESCE(p_efectivo, 0), COALESCE(p_yape, 0), COALESCE(p_plin, 0), COALESCE(p_transferencia, 0)) < 0 THEN
    RAISE EXCEPTION 'Ningún monto puede ser negativo';
  END IF;
  v_total := ROUND(COALESCE(p_efectivo, 0) + COALESCE(p_yape, 0) + COALESCE(p_plin, 0) + COALESCE(p_transferencia, 0), 2);
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'El total tiene que ser mayor a cero. Si el cobro no debía existir, anúlalo.';
  END IF;
  IF p_cliente_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM clientes WHERE id = p_cliente_id) THEN
    RAISE EXCEPTION 'El cliente elegido no existe';
  END IF;
  v_cambio_cliente := p_cliente_id IS DISTINCT FROM v_c.cliente_id AND p_cliente_id IS NOT NULL;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('comprobante_id', comprobante_id, 'monto_aplicado', monto_aplicado,
           'es_a_cuenta', es_a_cuenta) ORDER BY id), '[]'::jsonb),
         array_agg(comprobante_id ORDER BY created_at, id) FILTER (WHERE NOT es_a_cuenta AND comprobante_id IS NOT NULL)
    INTO v_antes_aplic, v_destinos
    FROM cobros_aplicaciones WHERE cobro_id = p_cobro_id;

  INSERT INTO cobros_correcciones (cobro_id, usuario_id, usuario_nombre, antes, despues, motivo)
  VALUES (p_cobro_id, v_quien.uid, v_quien.nombre,
    jsonb_build_object('cliente_id', v_c.cliente_id, 'efectivo', v_c.efectivo, 'yape', v_c.yape, 'plin', v_c.plin,
                       'transferencia', v_c.transferencia, 'total', v_c.total, 'nro_operacion', v_c.nro_operacion,
                       'aplicaciones', v_antes_aplic),
    jsonb_build_object('cliente_id', COALESCE(p_cliente_id, v_c.cliente_id), 'efectivo', COALESCE(p_efectivo, 0),
                       'yape', COALESCE(p_yape, 0), 'plin', COALESCE(p_plin, 0),
                       'transferencia', COALESCE(p_transferencia, 0), 'total', v_total,
                       'nro_operacion', COALESCE(NULLIF(TRIM(p_nro_operacion), ''), v_c.nro_operacion)),
    TRIM(p_motivo));

  UPDATE cobros
     SET cliente_id = COALESCE(p_cliente_id, cliente_id),
         efectivo = COALESCE(p_efectivo, 0),
         yape = COALESCE(p_yape, 0),
         plin = COALESCE(p_plin, 0),
         transferencia = COALESCE(p_transferencia, 0),
         total = v_total,
         nro_operacion = COALESCE(NULLIF(TRIM(p_nro_operacion), ''), nro_operacion),
         notas = TRIM(BOTH ' ·' FROM COALESCE(notas, '') || ' · Corregido: ' || TRIM(p_motivo))
   WHERE id = p_cobro_id;

  -- Rearmar a qué comprobantes se aplica.
  IF v_cambio_cliente OR v_c.cliente_id IS NULL THEN
    PERFORM aplicar_cobro_fifo(p_cobro_id);
  ELSE
    DELETE FROM cobros_aplicaciones WHERE cobro_id = p_cobro_id;
    v_resto := v_total;
    -- 1) el comprobante de su propia venta (venta directa: referencia_id es
    --    el pedido); 2) los mismos comprobantes de antes, en el orden en que
    --    se aplicaron; 3) los más antiguos.
    FOR v_comp IN
      SELECT c.id,
             c.total - COALESCE((SELECT SUM(a.monto_aplicado) FROM cobros_aplicaciones a WHERE a.comprobante_id = c.id), 0) AS saldo,
             CASE WHEN v_c.referencia_id IS NOT NULL AND c.pedido_id = v_c.referencia_id THEN 0
                  ELSE COALESCE(array_position(v_destinos, c.id), 2147483647) END AS prioridad
        FROM comprobantes c
       WHERE c.cliente_id = v_c.cliente_id AND c.estado <> 'anulado'
       ORDER BY prioridad, c.fecha_emision, c.created_at
    LOOP
      EXIT WHEN v_resto <= 0;
      CONTINUE WHEN v_comp.saldo <= 0;
      v_aplicar := LEAST(v_resto, v_comp.saldo);
      INSERT INTO cobros_aplicaciones (cobro_id, comprobante_id, monto_aplicado, es_a_cuenta)
      VALUES (p_cobro_id, v_comp.id, v_aplicar, FALSE);
      v_resto := v_resto - v_aplicar;
    END LOOP;
    IF v_resto > 0.001 THEN
      INSERT INTO cobros_aplicaciones (cobro_id, comprobante_id, monto_aplicado, es_a_cuenta)
      VALUES (p_cobro_id, NULL, v_resto, TRUE);
    END IF;
  END IF;

  -- El asiento, si existía, se rehace con lo corregido.
  UPDATE asientos_contables SET estado = 'anulado'
   WHERE referencia_tabla = 'cobros' AND referencia_id = p_cobro_id AND estado <> 'anulado';

  RETURN jsonb_build_object('ok', true, 'cobro', v_c.numero, 'total_antes', v_c.total, 'total', v_total);
END;
$function$;
