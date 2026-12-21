-- =====================================================================
-- Made in Brazil Delivery — Dias fechados (MB-256)
--
-- Por quê: a loja só conhece o horário da semana. Num recesso ela abriria
-- sozinha às 10h, e "fechada" à mão não volta sozinha.
-- Aqui a loja passa a conferir uma lista de datas: nelas não abre, em nenhum
-- modo; passou a data, segue o horário normal sem ninguém mexer.
--
-- dlv_settings:
--   closed_dates = 2026-12-23,2026-12-24 (vazia ou ausente = nada muda)
--   closed_note  = motivo que o cliente lê ("recesso de fim de ano")
-- =====================================================================

BEGIN;

INSERT INTO public.dlv_settings (key, value, description) VALUES
  ('closed_dates',
   '2026-12-23,2026-12-24,2026-12-25,2026-12-29,2026-12-30,2026-12-31,2027-01-01,2027-01-02,2027-01-03,2027-01-04,2027-01-05',
   'Dias em que a loja não abre, em nenhum modo (AAAA-MM-DD, separados por vírgula)'),
  ('closed_note', 'recesso de fim de ano',
   'Motivo que o cliente lê no cardápio nos dias de closed_dates');

CREATE FUNCTION public.dlv__dia_fechado(p_dia date)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT to_char(p_dia, 'YYYY-MM-DD') = ANY (
    regexp_split_to_array(btrim(public.dlv__config('closed_dates', '')), '\s*,\s*'));
$$;
REVOKE ALL ON FUNCTION public.dlv__dia_fechado(date) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.dlv__loja_aberta()
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_modo  text := public.dlv__config('store_mode', 'auto');
  v_local timestamp := public.dlv__agora_local();
BEGIN
  -- dia fechado ganha até de "aberta": loja aberta à mão e esquecida não abre no recesso
  IF public.dlv__dia_fechado(v_local::date) THEN RETURN false; END IF;
  IF v_modo = 'aberta' THEN RETURN true; END IF;
  IF v_modo = 'fechada' THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.dlv_opening_hours
     WHERE weekday = extract(dow FROM v_local)::int
       AND v_local::time >= opens_at AND v_local::time < closes_at
  );
END;
$$;

-- igual à de antes, mais 'recesso': nulo em dia comum; no dia fechado, o motivo e a
-- próxima data com horário de funcionamento
CREATE OR REPLACE FUNCTION public.dlv_status_loja()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'aberta', public.dlv__loja_aberta(),
    -- auto = segue o horário · aberta / fechada = forçada pelo painel
    'modo', public.dlv__config('store_mode', 'auto'),
    'horarios', coalesce((
      SELECT jsonb_agg(jsonb_build_object('dia', weekday, 'abre', to_char(opens_at, 'HH24:MI'), 'fecha', to_char(closes_at, 'HH24:MI'))
                       ORDER BY weekday, opens_at)
        FROM public.dlv_opening_hours), '[]'::jsonb),
    'recesso', CASE WHEN public.dlv__dia_fechado(public.dlv__agora_local()::date) THEN jsonb_build_object(
      'motivo', public.dlv__config('closed_note', ''),
      'volta', (
        SELECT to_char(min(d), 'YYYY-MM-DD')
          FROM generate_series(public.dlv__agora_local()::date + 1, public.dlv__agora_local()::date + 60, interval '1 day') d
         WHERE NOT public.dlv__dia_fechado(d::date)
           AND EXISTS (SELECT 1 FROM public.dlv_opening_hours h WHERE h.weekday = extract(dow FROM d)::int))
    ) END
  );
$$;

-- igual à de antes, mais a recusa de "aberta" em dia fechado: gravada, ela não abriria
-- hoje e abriria sozinha à meia-noite do primeiro dia fora da lista
CREATE OR REPLACE FUNCTION public.dlv_configurar_loja(p_modo text, p_aceite_automatico boolean, p_operador text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_por text; v_modo_atual text; v_aceite_atual text;
BEGIN
  PERFORM public.dlv__exigir_painel();
  v_por := public.dlv__exigir_operador_nome(p_operador);
  IF p_modo IS NOT NULL AND p_modo NOT IN ('auto', 'aberta', 'fechada') THEN
    RAISE EXCEPTION 'Situação da loja inválida: %', p_modo;
  END IF;
  IF p_modo = 'aberta' AND public.dlv__dia_fechado(public.dlv__agora_local()::date) THEN
    RAISE EXCEPTION 'Hoje a casa está fechada e o delivery não abre. Ele volta sozinho no próximo dia de funcionamento.';
  END IF;

  SELECT value INTO v_modo_atual   FROM public.dlv_settings WHERE key = 'store_mode'  FOR UPDATE;
  SELECT value INTO v_aceite_atual FROM public.dlv_settings WHERE key = 'auto_accept' FOR UPDATE;

  IF p_modo IS NOT NULL THEN
    UPDATE public.dlv_settings SET value = p_modo WHERE key = 'store_mode';
    PERFORM public.dlv__registrar_mudanca('loja', NULL, 'loja', 'situação', v_modo_atual, p_modo, v_por);
  END IF;
  IF p_aceite_automatico IS NOT NULL THEN
    UPDATE public.dlv_settings SET value = p_aceite_automatico::text WHERE key = 'auto_accept';
    PERFORM public.dlv__registrar_mudanca('loja', NULL, 'loja', 'aceite automático', v_aceite_atual, p_aceite_automatico::text, v_por);
  END IF;

  RETURN jsonb_build_object(
    'modo', public.dlv__config('store_mode', 'auto'),
    'aceite_automatico', public.dlv__config('auto_accept', 'false') = 'true',
    'aberta', public.dlv__loja_aberta()
  );
END;
$$;

COMMIT;
