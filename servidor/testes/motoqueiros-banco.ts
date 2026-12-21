// Testa motoqueiros e valores do acerto pelo painel (MB-257) num Postgres em memória (PGlite),
// com todas as migrations do servidor aplicadas.
// Uso (precisa de bun + @electric-sql/pglite): MIGRATIONS=servidor/migrations bun servidor/testes/motoqueiros-banco.ts
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "fs";

const DIR = process.env.MIGRATIONS!;
const db = new PGlite();
let passou = 0, falhou = 0;

const sql = async (q: string, params: any[] = []) => (await db.query(q, params)).rows as any[];
const um = async (q: string, params: any[] = []) => Object.values((await sql(q, params))[0] ?? {})[0] as any;

async function como<T>(papel: "anon" | "authenticated" | "service_role", sub: string | null, fn: () => Promise<T>) {
  await db.exec("RESET ROLE");
  await sql("select set_config('request.jwt.claim.sub', $1, false)", [sub ?? ""]);
  await db.exec(`SET ROLE ${papel}`);
  try { return await fn(); } finally { await db.exec("RESET ROLE"); }
}

async function ok<T>(nome: string, fn: () => Promise<T>, conferir?: (r: T) => boolean | string) {
  try {
    const r = await fn();
    const c = conferir ? conferir(r) : true;
    if (c !== true) throw new Error(typeof c === "string" ? c : "resultado inesperado: " + JSON.stringify(r).slice(0, 400));
    passou++; console.log("✅", nome);
    return r;
  } catch (e: any) { falhou++; console.log("❌", nome, "→", e.message); return undefined as any; }
}
async function recusa(nome: string, fn: () => Promise<any>, trecho?: string) {
  try { await fn(); falhou++; console.log("❌", nome, "→ deveria ter sido recusado"); }
  catch (e: any) {
    if (trecho && !String(e.message).includes(trecho)) { falhou++; console.log("❌", nome, "→ recusado com outra mensagem:", e.message); }
    else { passou++; console.log("✅", nome, "· recusado:", String(e.message).slice(0, 100)); }
  }
}

// ---------------------------------------------------------------- ambiente Supabase mínimo
await db.exec(`
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
  CREATE SCHEMA storage; GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets(id), name text NOT NULL, owner uuid);
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated, service_role;
  GRANT SELECT ON storage.buckets TO anon, authenticated, service_role;
  CREATE SCHEMA net;
  CREATE TABLE net.chamadas (id bigserial PRIMARY KEY, url text, body jsonb, headers jsonb);
  CREATE FUNCTION net.http_post(url text, body jsonb, headers jsonb) RETURNS bigint LANGUAGE sql AS
    $$ INSERT INTO net.chamadas (url, body, headers) VALUES (url, body, headers) RETURNING id $$;
`);

for (const f of readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()) {
  try { await db.exec(readFileSync(`${DIR}/${f}`, "utf8")); }
  catch (e: any) { console.log("💥 migration falhou:", f, "→", e.message); process.exit(1); }
}
console.log("📦 migrations aplicadas");

const PAINEL = "11111111-1111-1111-1111-111111111111";
const ESTRANHO = "22222222-2222-2222-2222-222222222222";
await db.exec(`
  INSERT INTO auth.users (id) VALUES ('${PAINEL}'), ('${ESTRANHO}');
  INSERT INTO public.pdv_panel_users (user_id, display_name, role) VALUES ('${PAINEL}', 'Jennifer', 'caixa');
`);

const salvar = (id: string | null, nome: string | null, fone: string | null, ativo: boolean | null, por = "Jennifer") =>
  um("select dlv_salvar_motoqueiro($1, $2, $3, $4, $5)", [id, nome, fone, ativo, por]);
const acerto = (fixo: number | null, perto: number | null, raio: number | null, por = "Jennifer") =>
  um("select dlv_configurar_acerto($1, $2, $3, $4)", [fixo, perto, raio, por]);
const painel = <T>(fn: () => Promise<T>) => como("authenticated", PAINEL, fn);

// ---------------------------------------------------------------- motoqueiros
const novo = await ok("cria motoqueiro", () => painel(() => salvar(null, "  Vinicius ", "(17) 99999-0000", null)),
  (r) => r.nome === "Vinicius" && r.telefone === "17999990000" && r.ativo === true);
await recusa("não cria repetido", () => painel(() => salvar(null, "VINICIUS", null, null)), "Já existe");
await ok("edita só o nome, telefone fica", () => painel(() => salvar(novo.id, "Vinícius S.", null, null)),
  (r) => r.nome === "Vinícius S." && r.telefone === "17999990000" && r.ativo === true);
await ok("troca só maiúscula do próprio nome", () => painel(() => salvar(novo.id, "VINÍCIUS S.", null, null)), (r) => r.nome === "VINÍCIUS S.");
await ok("apaga o telefone", () => painel(() => salvar(novo.id, null, "", null)), (r) => r.telefone === null && r.nome === "VINÍCIUS S.");
await ok("pausa", () => painel(() => salvar(novo.id, null, null, false)), (r) => r.ativo === false);
await recusa("nome de um pausado avisa que é só ligar", () => painel(() => salvar(null, "vinícius s.", null, null)), "pausado");
await ok("religa", () => painel(() => salvar(novo.id, null, null, true)), (r) => r.ativo === true);
await recusa("nome vazio", () => painel(() => salvar(novo.id, "  ", null, null)), "Escreva o nome");
await recusa("novo sem nome", () => painel(() => salvar(null, null, null, null)), "Escreva o nome");
await recusa("telefone sem DDD", () => painel(() => salvar(novo.id, null, "99999", null)), "DDD");
await recusa("motoqueiro que não existe", () => painel(() => salvar(ESTRANHO, "X", null, null)), "não encontrado");
await recusa("sem operador", () => painel(() => salvar(null, "Outro", null, null, " ")), "quem está operando");
await ok("histórico de quem mexeu", () => sql("select field, old_value, new_value, by_name from dlv_menu_changes where target = 'motoqueiro' order by created_at"),
  (r) => (r.length === 6 && r.every((x) => x.by_name === "Jennifer")) || JSON.stringify(r));

// ---------------------------------------------------------------- valores do acerto
const outras = () => um("select md5(string_agg(key || '=' || value, ',' order by key)) from dlv_settings where key not in ('courier_daily_cents','courier_short_fee_cents','courier_short_km')");
const antes = await outras();
await ok("salva o fixo e não mexe no resto", () => painel(() => acerto(4500, null, null)),
  (r) => r.fixo_cents === 4500 && r.perto_cents === 200 && Number(r.raio_km) === 2 || JSON.stringify(r));
await ok("salva entrega perto e distância", () => painel(() => acerto(null, 250, 2.5)), (r) => r.fixo_cents === 4500 && r.perto_cents === 250 && Number(r.raio_km) === 2.5);
await ok("o acerto do dia usa o valor novo", () => painel(() => um("select dlv_acerto_do_dia(null)")),
  (r) => r.fixo_cents === 4500 && r.perto_cents === 250 && Number(r.raio_km) === 2.5);
await ok("nenhuma outra configuração mudou", outras, (r) => r === antes);
await recusa("fixo negativo", () => painel(() => acerto(-1, null, null)), "Fixo do dia");
await recusa("distância zero", () => painel(() => acerto(null, null, 0)), "Distância");

// ---------------------------------------------------------------- quem não pode
for (const [quem, papel, sub] of [["visitante", "anon", null], ["usuário fora do painel", "authenticated", ESTRANHO]] as const) {
  const msg = papel === "anon" ? "permission denied" : "Sem permissão";
  await recusa(`${quem} não cria motoqueiro`, () => como(papel, sub, () => salvar(null, "Intruso", null, null)), msg);
  await recusa(`${quem} não mexe no acerto`, () => como(papel, sub, () => acerto(1, null, null)), msg);
}
await recusa("nem o painel grava direto em dlv_couriers", () => painel(() => sql("insert into dlv_couriers (name) values ('Direto')")), "permission denied");
await recusa("nem o painel grava direto em dlv_settings", () => painel(() => sql("update dlv_settings set value = 'aberta' where key = 'store_mode'")), "permission denied");
await db.exec(`UPDATE public.pdv_panel_users SET is_active = false WHERE user_id = '${PAINEL}'`);
await recusa("usuário do painel desligado não grava", () => painel(() => salvar(null, "Intruso", null, null)), "Sem permissão");

console.log(`\n${passou} passaram, ${falhou} falharam`);
process.exit(falhou ? 1 : 0);
