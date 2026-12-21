-- =====================================================================
-- Made in Brazil Delivery — motoqueiros e valores do acerto pelo painel (MB-257)
--
-- A 20260914213000_dlv_gestao tirou do painel a escrita direta nas tabelas
-- ("escrita só por função"), mas a tela de Motoqueiros continuou gravando
-- direto em dlv_couriers e dlv_settings: "permission denied for table
-- dlv_couriers". Faltavam as funções. Esta migration cria as duas:
--   * dlv_salvar_motoqueiro: cria, edita, pausa e religa;
--   * dlv_configurar_acerto: fixo do dia, valor da entrega perto e distância.
--     Só essas três chaves: o painel não ganha acesso ao resto de dlv_settings.
-- Toda mudança fica em dlv_menu_changes (quem, quando, de quanto para quanto).
-- A escrita direta continua fechada. Não apaga nem altera nenhum dado.
-- =====================================================================

BEGIN;

ALTER TABLE public.dlv_menu_changes DROP CONSTRAINT dlv_menu_changes_target_check;
ALTER TABLE public.dlv_menu_changes ADD CONSTRAINT dlv_menu_changes_target_check
  CHECK (target IN ('item', 'opcao', 'loja', 'tamanho', 'motoqueiro'));

-- p_motoqueiro NULL = cadastra um novo. Nos outros campos NULL = não mexe;
-- telefone vazio ('') = apaga o telefone.
CREATE FUNCTION public.dlv_salvar_motoqueiro(p_motoqueiro uuid, p_nome text, p_telefone text, p_ativo boolean, p_operador text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c     public.dlv_couriers%ROWTYPE;
  n     public.dlv_couriers%ROWTYPE;
  igual record;
  v_por  text;
  v_nome text := btrim(p_nome);
  v_fone text := nullif(regexp_replace(p_telefone, '\D', '', 'g'), '');
BEGIN
  PERFORM public.dlv__exigir_painel();
  v_por := public.dlv__exigir_operador_nome(p_operador);

  IF p_motoqueiro IS NULL AND v_nome IS NULL THEN RAISE EXCEPTION 'Escreva o nome do motoqueiro'; END IF;
  IF v_nome = '' THEN RAISE EXCEPTION 'Escreva o nome do motoqueiro'; END IF;
  IF length(v_nome) > 60 THEN RAISE EXCEPTION 'Nome muito longo (máximo de 60 letras)'; END IF;
  IF length(v_fone) NOT IN (10, 11) THEN RAISE EXCEPTION 'Telefone precisa ter DDD e número'; END IF;

  -- um cadastro de cada vez: dois toques no botão não criam dois iguais
  PERFORM pg_advisory_xact_lock(hashtext('dlv_couriers'));

  IF p_motoqueiro IS NOT NULL THEN
    SELECT * INTO c FROM public.dlv_couriers WHERE id = p_motoqueiro FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Motoqueiro não encontrado'; END IF;
  END IF;

  -- nome repetido não entra: o resumo do dia soma as entregas pelo nome
  IF v_nome IS NOT NULL AND (p_motoqueiro IS NULL OR lower(v_nome) <> lower(btrim(c.name))) THEN
    SELECT name, is_active INTO igual FROM public.dlv_couriers
     WHERE lower(btrim(name)) = lower(v_nome) AND id IS DISTINCT FROM p_motoqueiro LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Já existe um motoqueiro com o nome %.%', igual.name,
        CASE WHEN igual.is_active THEN '' ELSE ' Ele está pausado: é só ligar.' END;
    END IF;
  END IF;

  IF p_motoqueiro IS NULL THEN
    INSERT INTO public.dlv_couriers (name, phone, is_active)
    VALUES (v_nome, v_fone, coalesce(p_ativo, true)) RETURNING * INTO n;
    PERFORM public.dlv__registrar_mudanca('motoqueiro', n.id, n.name, 'cadastro', NULL, 'novo', v_por);
  ELSE
    UPDATE public.dlv_couriers SET
      name      = coalesce(v_nome, name),
      phone     = CASE WHEN p_telefone IS NULL THEN phone ELSE v_fone END,
      is_active = coalesce(p_ativo, is_active)
    WHERE id = c.id RETURNING * INTO n;
    PERFORM public.dlv__registrar_mudanca('motoqueiro', n.id, n.name, 'nome', c.name, n.name, v_por);
    PERFORM public.dlv__registrar_mudanca('motoqueiro', n.id, n.name, 'telefone', c.phone, n.phone, v_por);
    PERFORM public.dlv__registrar_mudanca('motoqueiro', n.id, n.name, 'situação',
      CASE WHEN c.is_active THEN 'ativo' ELSE 'pausado' END,
      CASE WHEN n.is_active THEN 'ativo' ELSE 'pausado' END, v_por);
  END IF;

  RETURN jsonb_build_object('id', n.id, 'nome', n.name, 'telefone', n.phone, 'ativo', n.is_active);
END;
$$;

-- valores do acerto (NULL = não mexe)
CREATE FUNCTION public.dlv_configurar_acerto(p_fixo_cents bigint, p_perto_cents bigint, p_raio_km numeric, p_operador text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_por   text;
  v_fixo  bigint;
  v_perto bigint;
  v_raio  numeric;
BEGIN
  PERFORM public.dlv__exigir_painel();
  v_por := public.dlv__exigir_operador_nome(p_operador);
  IF p_fixo_cents  NOT BETWEEN 0 AND 100000 THEN RAISE EXCEPTION 'Fixo do dia precisa ficar entre R$ 0 e R$ 1.000'; END IF;
  IF p_perto_cents NOT BETWEEN 0 AND 100000 THEN RAISE EXCEPTION 'Valor da entrega precisa ficar entre R$ 0 e R$ 1.000'; END IF;
  IF NOT (p_raio_km > 0 AND p_raio_km <= 50) THEN RAISE EXCEPTION 'Distância precisa ficar entre 0 e 50 km'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('dlv_acerto_valores'));
  v_fixo  := public.dlv__config('courier_daily_cents', '0')::bigint;
  v_perto := public.dlv__config('courier_short_fee_cents', '0')::bigint;
  v_raio  := public.dlv__config('courier_short_km', '2')::numeric;

  IF p_fixo_cents IS NOT NULL THEN
    INSERT INTO public.dlv_settings (key, value) VALUES ('courier_daily_cents', p_fixo_cents::text)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value;
    PERFORM public.dlv__registrar_mudanca('loja', NULL, 'motoqueiros', 'fixo do dia', public.dlv__brl(v_fixo), public.dlv__brl(p_fixo_cents), v_por);
  END IF;
  IF p_perto_cents IS NOT NULL THEN
    INSERT INTO public.dlv_settings (key, value) VALUES ('courier_short_fee_cents', p_perto_cents::text)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value;
    PERFORM public.dlv__registrar_mudanca('loja', NULL, 'motoqueiros', 'entrega perto', public.dlv__brl(v_perto), public.dlv__brl(p_perto_cents), v_por);
  END IF;
  IF p_raio_km IS NOT NULL THEN
    INSERT INTO public.dlv_settings (key, value) VALUES ('courier_short_km', trim_scale(p_raio_km)::text)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value;
    PERFORM public.dlv__registrar_mudanca('loja', NULL, 'motoqueiros', 'distância perto',
      trim_scale(v_raio)::text || ' km', trim_scale(p_raio_km)::text || ' km', v_por);
  END IF;

  RETURN jsonb_build_object(
    'fixo_cents',  public.dlv__config('courier_daily_cents', '0')::bigint,
    'perto_cents', public.dlv__config('courier_short_fee_cents', '0')::bigint,
    'raio_km',     public.dlv__config('courier_short_km', '2')::numeric);
END;
$$;

REVOKE ALL ON FUNCTION
  public.dlv_salvar_motoqueiro(uuid, text, text, boolean, text),
  public.dlv_configurar_acerto(bigint, bigint, numeric, text)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.dlv_salvar_motoqueiro(uuid, text, text, boolean, text),
  public.dlv_configurar_acerto(bigint, bigint, numeric, text)
TO authenticated;

COMMIT;
