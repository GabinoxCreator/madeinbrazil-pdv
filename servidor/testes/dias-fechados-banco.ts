// Testa os dias fechados do delivery (MB-256) num Postgres em memória (PGlite), com todas as
// migrations do servidor aplicadas e o relógio da loja parado em cada data.
// Uso (precisa de bun + @electric-sql/pglite): MIGRATIONS=servidor/migrations bun servidor/testes/dias-fechados-banco.ts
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

// o relógio da loja passa a ler teste.agora
await db.exec(`CREATE OR REPLACE FUNCTION public.dlv__agora_local() RETURNS timestamp LANGUAGE sql STABLE AS
  $$ SELECT current_setting('teste.agora')::timestamp $$;`);
const em = (quando: string) => sql("select set_config('teste.agora', $1, false)", [quando]);
const modo = (m: string) => sql("update dlv_settings set value = $1 where key = 'store_mode'", [m]);
const aberta = async (quando: string) => { await em(quando); return como("anon", null, () => um("select dlv_status_loja()")).then((r: any) => r.aberta); };
const espera = (quando: string, certo: boolean, porque = "") =>
  ok(`${quando} → ${certo ? "aberta" : "fechada"}${porque ? " (" + porque + ")" : ""}`, () => aberta(quando), (r) => r === certo);

const PAINEL = "11111111-1111-1111-1111-111111111111";
await db.exec(`
  INSERT INTO auth.users (id) VALUES ('${PAINEL}');
  INSERT INTO public.pdv_panel_users (user_id, display_name, role) VALUES ('${PAINEL}', 'Caixa Teste', 'caixa');
`);

console.log("\n— Modo automático, 11h de cada dia");
await modo("auto");
await espera("2026-12-21 11:00", true, "segunda antes do recesso");
await espera("2026-12-22 11:00", true, "terça, último dia");
for (const d of ["2026-12-23", "2026-12-24", "2026-12-25"]) await espera(`${d} 11:00`, false, "recesso");
await espera("2026-12-26 11:00", false, "sábado, sem horário");
await espera("2026-12-27 11:00", false, "domingo, sem horário");
await espera("2026-12-28 11:00", true, "segunda no meio do recesso");
for (const d of ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"])
  await espera(`${d} 11:00`, false, "recesso");
await espera("2027-01-06 11:00", true, "volta sozinha");

console.log("\n— Beiradas do horário");
await espera("2026-12-28 09:59", false);
await espera("2026-12-28 10:00", true);
await espera("2026-12-28 14:00", false);
await espera("2027-01-05 23:59", false);
await espera("2027-01-06 09:59", false);
await espera("2027-01-06 10:00", true);

console.log("\n— Modos à mão");
await modo("aberta");
await espera("2026-12-24 11:00", false, "aberta à mão não fura o recesso");
await espera("2026-12-28 20:00", true, "aberta à mão em dia comum, como sempre");
await modo("fechada");
await espera("2026-12-28 11:00", false, "fechada à mão, como sempre");
await modo("auto");

console.log("\n— Aviso ao cliente (motivo e data da volta)");
const recesso = async (quando: string) => { await em(quando); return (await como("anon", null, () => um("select dlv_status_loja()"))).recesso; };
for (const d of ["2026-12-23", "2026-12-25"])
  await ok(`${d}: recesso de fim de ano, volta 28/12`, () => recesso(`${d} 11:00`), (r) => r?.motivo === "recesso de fim de ano" && r?.volta === "2026-12-28");
for (const d of ["2026-12-29", "2027-01-05"])
  await ok(`${d}: recesso de fim de ano, volta 06/01`, () => recesso(`${d} 11:00`), (r) => r?.volta === "2027-01-06");
for (const d of ["2026-12-22", "2026-12-26", "2026-12-28", "2027-01-06"])
  await ok(`${d}: sem aviso de recesso`, () => recesso(`${d} 11:00`), (r) => r === null);

console.log("\n— Botão da loja no painel");
const botao = (quando: string, m: string) => em(quando).then(() => como("authenticated", PAINEL, () => um("select dlv_configurar_loja($1, null, 'Caixa Teste')", [m])));
const modoAtual = () => um("select value from dlv_settings where key = 'store_mode'");
await ok("24/12: ligar no horário (auto) continua valendo e segue fechada", () => botao("2026-12-24 11:00", "auto"), (r: any) => r.modo === "auto" && r.aberta === false);
await recusa("24/12: abrir à mão é recusado", () => botao("2026-12-24 11:00", "aberta"), "Hoje a casa está fechada");
await ok("e o modo segue auto: nada abre sozinho em 26/12 à meia-noite", modoAtual, (m) => m === "auto");
await espera("2026-12-26 00:01", false);
await ok("24/12: fechar à mão continua valendo", () => botao("2026-12-24 11:00", "fechada"), (r: any) => r.modo === "fechada");
await ok("28/12 20h: abrir à mão em dia comum, como sempre", () => botao("2026-12-28 20:00", "aberta"), (r: any) => r.modo === "aberta" && r.aberta === true);
await ok("28/12: volta para o horário", () => botao("2026-12-28 11:00", "auto"), (r: any) => r.modo === "auto" && r.aberta === true);

console.log("\n— Pedido");
await em("2026-12-28 11:00");
const menu: any = await como("anon", null, () => um("select dlv_cardapio_publico()"));
const itens = menu.categorias.flatMap((c: any) => c.itens);
const item = itens.find((i: any) => !i.pausado && !(i.tamanhos ?? []).length && !(i.grupos ?? []).some((g: any) => (g.min ?? g.minimo ?? 0) > 0) && i.preco_cents > 0);
const pedido = (fone: string) => JSON.stringify({
  modo: "retirada", cliente: { nome: "Teste Recesso", telefone: fone }, pagamento: { forma: "credito" },
  itens: [{ item_id: item.id, quantidade: 1 }],
});
const pedir = (quando: string, fone: string) => em(quando).then(() => como("anon", null, () => um("select dlv_criar_pedido($1)", [pedido(fone)])));
const total = () => um("select count(*)::int from dlv_orders");
await ok(`28/12 11h recebe pedido do cardápio (${item?.nome})`, () => pedir("2026-12-28 11:00", "17911110001"), (r: any) => !!r.pedido_id);
await recusa("24/12 11h recusa pedido do cardápio", () => pedir("2026-12-24 11:00", "17911110002"), "A loja está fechada agora");
await recusa("04/01 11h recusa pedido do cardápio", () => pedir("2027-01-04 11:00", "17911110003"), "A loja está fechada agora");
await ok("06/01 11h volta a receber", () => pedir("2027-01-06 11:00", "17911110004"), (r: any) => !!r.pedido_id);
await ok("só os 2 pedidos dos dias abertos ficaram gravados", total, (n) => n === 2);
await ok("cardápio público em 24/12 diz que a loja está fechada", async () => { await em("2026-12-24 11:00"); return como("anon", null, () => um("select dlv_cardapio_publico()")); },
  (r: any) => (r.loja?.aberta === false) || JSON.stringify(Object.keys(r)));

console.log("\n— Lista vazia, ausente e com espaço");
await sql("update dlv_settings set value = '' where key = 'closed_dates'");
await espera("2026-12-24 11:00", true, "lista vazia: segue o horário");
await sql("update dlv_settings set value = ' 2026-12-24 , 2026-12-25 ' where key = 'closed_dates'");
await espera("2026-12-24 11:00", false, "espaços não atrapalham");
await espera("2026-12-25 11:00", false, "espaços não atrapalham");
await sql("delete from dlv_settings where key = 'closed_dates'");
await espera("2026-12-24 11:00", true, "sem a chave: segue o horário");

console.log("\n— Permissão");
await recusa("anônimo não chama a função interna direto", () => como("anon", null, () => um("select dlv__loja_aberta()")), "permission denied");
await recusa("nem a do dia fechado", () => como("anon", null, () => um("select dlv__dia_fechado('2026-12-24')")), "permission denied");
await recusa("o painel também não", () => como("authenticated", PAINEL, () => um("select dlv__dia_fechado('2026-12-24')")), "permission denied");
await recusa("anônimo não mexe na loja", () => como("anon", null, () => um("select dlv_configurar_loja('auto', null, 'x')")), "permission denied");

console.log(`\n${passou} passaram · ${falhou} falharam`);
process.exit(falhou ? 1 : 0);
