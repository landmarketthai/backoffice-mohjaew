/* eslint-disable @typescript-eslint/no-explicit-any -- rows are untyped JSON, exactly like untyped supabase-js results the call sites were written against */
// A small, server-only stand-in for the subset of the supabase-js data API
// this app uses (`.from(table)` query builder and `.rpc(fn, args)`), executed
// directly against PostgreSQL (Neon) with parameterised SQL.
//
// Why a compatibility layer instead of rewriting every call site: the booking,
// payment and notification code (and the source-level guard tests that pin
// its security invariants) stay byte-for-byte the same, so the move off
// Supabase changes only *where* queries run, not *what* they do. All
// concurrency-critical logic (double-booking protection, payment transitions)
// already lives inside PostgreSQL functions and is called unchanged.
//
// Result shape matches supabase-js: `{ data, error, count }`. Rows are
// produced by PostgreSQL's own json functions (json_agg / to_json), which is
// how PostgREST serialises them too, so timestamps, numerics and jsonb come
// back in the same JSON form the call sites already expect.
//
// Supported surface (everything else throws loudly rather than guessing):
//   select(columns, { count: "exact", head })  — plain columns, "*",
//       and one-level embeds `other_table(col, col)` resolved through a
//       single-column foreign key in either direction
//   eq neq gt gte lt lte in is not(col, "is"|"eq"|"in", v) or("a.ilike.x,b.eq.y")
//   order limit range single maybeSingle
//   insert update upsert delete (+ .select(columns) for RETURNING)

export type DbError = {
  message: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
};

export type DbResult<T = any> = {
  data: T;
  error: DbError | null;
  count: number | null;
};

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`db-compat: unsupported identifier "${name}"`);
  return `"${name}"`;
}

function toDbError(err: unknown): DbError {
  const e = err as { message?: string; code?: string; detail?: string; hint?: string };
  return {
    message: e?.message ?? "database_error",
    code: e?.code,
    details: e?.detail ?? null,
    hint: e?.hint ?? null,
  };
}

// ── catalog lookups (cached per process) ────────────────────────────────────

type ColumnTypes = Map<string, string>;
const columnTypeCache = new Map<string, Promise<ColumnTypes>>();

function columnTypes(db: Queryable, table: string): Promise<ColumnTypes> {
  let p = columnTypeCache.get(table);
  if (!p) {
    p = db
      .query(
        `select column_name, data_type from information_schema.columns
          where table_schema = 'public' and table_name = $1`,
        [table],
      )
      .then(({ rows }) => new Map(rows.map((r) => [r.column_name as string, r.data_type as string])));
    p.catch(() => columnTypeCache.delete(table));
    columnTypeCache.set(table, p);
  }
  return p;
}

type FkLink = { kind: "to_one" | "to_many"; localCol: string; remoteCol: string };
const fkCache = new Map<string, Promise<FkLink>>();

const FK_SQL = `
  select a1.attname as from_col, a2.attname as to_col
    from pg_constraint c
    join pg_class s on s.oid = c.conrelid
    join pg_namespace ns on ns.oid = s.relnamespace and ns.nspname = 'public'
    join pg_class t on t.oid = c.confrelid
    join pg_attribute a1 on a1.attrelid = c.conrelid and a1.attnum = c.conkey[1]
    join pg_attribute a2 on a2.attrelid = c.confrelid and a2.attnum = c.confkey[1]
   where c.contype = 'f' and array_length(c.conkey, 1) = 1
     and s.relname = $1 and t.relname = $2`;

function fkLink(db: Queryable, base: string, embedded: string): Promise<FkLink> {
  const key = `${base}->${embedded}`;
  let p = fkCache.get(key);
  if (!p) {
    p = (async () => {
      const toOne = await db.query(FK_SQL, [base, embedded]);
      if (toOne.rows.length === 1) {
        return { kind: "to_one" as const, localCol: toOne.rows[0].from_col, remoteCol: toOne.rows[0].to_col };
      }
      const toMany = await db.query(FK_SQL, [embedded, base]);
      if (toMany.rows.length === 1) {
        return { kind: "to_many" as const, localCol: toMany.rows[0].to_col, remoteCol: toMany.rows[0].from_col };
      }
      throw new Error(`db-compat: no unique foreign key between ${base} and ${embedded}`);
    })();
    p.catch(() => fkCache.delete(key));
    fkCache.set(key, p);
  }
  return p;
}

type RpcSignature = {
  args: { name: string; type: string }[];
  returnsSet: boolean;
  returnKind: "void" | "row" | "scalar";
};
const rpcCache = new Map<string, Promise<RpcSignature[]>>();

const RPC_SQL = `
  select p.proretset as returns_set,
         t.typtype as typtype,
         t.typname as typname,
         coalesce((
           select json_agg(json_build_object('name', a.n, 'type', format_type(a.t, null)) order by a.ord)
             from unnest(
                    p.proargnames,
                    coalesce(p.proallargtypes, p.proargtypes::oid[]),
                    coalesce(p.proargmodes, array_fill('i'::"char", array[p.pronargs]))
                  ) with ordinality as a(n, t, m, ord)
            where a.m in ('i', 'b', 'v')
         ), '[]'::json) as args
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
    join pg_type t on t.oid = p.prorettype
   where p.proname = $1`;

function rpcSignatures(db: Queryable, fn: string): Promise<RpcSignature[]> {
  let p = rpcCache.get(fn);
  if (!p) {
    p = db.query(RPC_SQL, [fn]).then(({ rows }) =>
      rows.map((r) => ({
        args: r.args as { name: string; type: string }[],
        returnsSet: Boolean(r.returns_set),
        returnKind:
          r.typname === "void"
            ? ("void" as const)
            : r.typtype === "c" || r.typname === "record"
              ? ("row" as const)
              : ("scalar" as const),
      })),
    );
    p.catch(() => rpcCache.delete(fn));
    rpcCache.set(fn, p);
  }
  return p;
}

function isJsonType(type: string | undefined): boolean {
  return type === "json" || type === "jsonb";
}

function encodeValue(value: unknown, type: string | undefined): unknown {
  if (value === undefined) return null;
  if (value !== null && isJsonType(type)) return JSON.stringify(value);
  return value;
}

// ── RPC ─────────────────────────────────────────────────────────────────────

export async function callRpc(
  db: Queryable,
  fn: string,
  args: Record<string, unknown> = {},
): Promise<DbResult> {
  try {
    const sigs = await rpcSignatures(db, fn);
    const keys = Object.keys(args);
    // Same rule PostgREST uses: pick the overload whose parameter names cover
    // the supplied keys, preferring the closest match.
    const sig = sigs
      .filter((s) => keys.every((k) => s.args.some((a) => a.name === k)))
      .sort((a, b) => a.args.length - b.args.length)[0];
    if (!sig) {
      return { data: null, error: { message: `function public.${fn} not found for given arguments`, code: "PGRST202" }, count: null };
    }
    const values: unknown[] = [];
    const named = keys.map((k) => {
      const type = sig.args.find((a) => a.name === k)!.type;
      values.push(encodeValue(args[k], type));
      return `${ident(k)} => $${values.length}::${type}`;
    });
    const call = `public.${ident(fn)}(${named.join(", ")})`;
    let sql: string;
    if (sig.returnsSet) sql = `select coalesce(json_agg(r), '[]'::json) as v from ${call} r`;
    else if (sig.returnKind === "row") sql = `select to_json(r) as v from ${call} r`;
    else if (sig.returnKind === "void") sql = `select ${call}, null::json as v`;
    else sql = `select to_json(${call}) as v`;
    const { rows } = await db.query(sql, values);
    let data = rows[0]?.v ?? null;
    // A composite-returning function that produced SQL NULL comes back as a
    // row of nulls from `from fn() r`; PostgREST returns null for it.
    if (sig.returnKind === "row" && data && Object.values(data).every((v) => v === null)) data = null;
    return { data, error: null, count: null };
  } catch (err) {
    return { data: null, error: toDbError(err), count: null };
  }
}

// ── query builder ───────────────────────────────────────────────────────────

type Filter = (push: (v: unknown) => string) => string;
type Action = "select" | "insert" | "update" | "upsert" | "delete";

function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of input) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export class QueryBuilder<T = any[]> implements PromiseLike<DbResult<T>> {
  private action: Action = "select";
  private columns = "*";
  private returning: string | null = null;
  private countExact = false;
  private headOnly = false;
  private filters: Filter[] = [];
  private orders: string[] = [];
  private limitN: number | null = null;
  private offsetN: number | null = null;
  private singleMode: "single" | "maybe" | null = null;
  private values: Record<string, unknown>[] = [];
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};

  private db: Queryable;
  private table: string;

  constructor(db: Queryable, table: string) {
    ident(table);
    this.db = db;
    this.table = table;
  }

  select(columns = "*", opts: { count?: "exact"; head?: boolean } = {}): this {
    if (this.action === "select") {
      this.columns = columns;
      this.countExact = opts.count === "exact";
      this.headOnly = Boolean(opts.head);
    } else {
      this.returning = columns;
    }
    return this;
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]): this {
    this.action = "insert";
    this.values = Array.isArray(values) ? values : [values];
    return this;
  }

  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    opts: { onConflict?: string; ignoreDuplicates?: boolean } = {},
  ): this {
    this.action = "upsert";
    this.values = Array.isArray(values) ? values : [values];
    this.upsertOpts = opts;
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.action = "update";
    this.values = [values];
    return this;
  }

  delete(): this {
    this.action = "delete";
    return this;
  }

  private cmp(col: string, op: string, value: unknown): this {
    this.filters.push((push) => `t.${ident(col)} ${op} ${push(value)}`);
    return this;
  }
  eq(col: string, value: unknown) { return this.cmp(col, "=", value); }
  neq(col: string, value: unknown) { return this.cmp(col, "<>", value); }
  gt(col: string, value: unknown) { return this.cmp(col, ">", value); }
  gte(col: string, value: unknown) { return this.cmp(col, ">=", value); }
  lt(col: string, value: unknown) { return this.cmp(col, "<", value); }
  lte(col: string, value: unknown) { return this.cmp(col, "<=", value); }

  in(col: string, values: readonly unknown[]): this {
    this.filters.push((push) => `t.${ident(col)} = any(${push([...values])})`);
    return this;
  }

  is(col: string, value: null | boolean): this {
    const v = value === null ? "null" : value ? "true" : "false";
    this.filters.push(() => `t.${ident(col)} is ${v}`);
    return this;
  }

  not(col: string, op: "is" | "eq" | "in", value: unknown): this {
    if (op === "is") {
      const v = value === null ? "null" : value ? "true" : "false";
      this.filters.push(() => `t.${ident(col)} is not ${v}`);
    } else if (op === "eq") {
      this.filters.push((push) => `t.${ident(col)} is distinct from ${push(value)}`);
    } else {
      this.filters.push((push) => `not (t.${ident(col)} = any(${push(value)}))`);
    }
    return this;
  }

  // PostgREST logic-tree subset: "col.op.value,col.op.value" (no nesting).
  or(expression: string): this {
    const parts = splitTopLevel(expression).map((part) => {
      const first = part.indexOf(".");
      const second = part.indexOf(".", first + 1);
      if (first < 1 || second < 0) throw new Error(`db-compat: unsupported or() term "${part}"`);
      return { col: part.slice(0, first), op: part.slice(first + 1, second), value: part.slice(second + 1) };
    });
    this.filters.push((push) =>
      "(" +
      parts
        .map(({ col, op, value }) => {
          const c = `t.${ident(col)}`;
          switch (op) {
            case "eq": return `${c}::text = ${push(value)}`;
            case "ilike": return `${c}::text ilike ${push(value.replace(/\*/g, "%"))}`;
            case "like": return `${c}::text like ${push(value.replace(/\*/g, "%"))}`;
            default: throw new Error(`db-compat: unsupported or() operator "${op}"`);
          }
        })
        .join(" or ") +
      ")",
    );
    return this;
  }

  order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    const dir = opts.ascending === false ? "desc" : "asc";
    const nulls =
      opts.nullsFirst === undefined ? "" : opts.nullsFirst ? " nulls first" : " nulls last";
    this.orders.push(`t.${ident(col)} ${dir}${nulls}`);
    return this;
  }

  limit(n: number): this {
    this.limitN = Math.max(0, Math.trunc(n));
    return this;
  }

  range(from: number, to: number): this {
    this.offsetN = Math.max(0, Math.trunc(from));
    this.limitN = Math.max(0, Math.trunc(to) - Math.trunc(from) + 1);
    return this;
  }

  single(): QueryBuilder<any> {
    this.singleMode = "single";
    return this as unknown as QueryBuilder<any>;
  }

  maybeSingle(): QueryBuilder<any> {
    this.singleMode = "maybe";
    return this as unknown as QueryBuilder<any>;
  }

  then<R1 = DbResult<T>, R2 = never>(
    onfulfilled?: ((value: DbResult<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    return (this.execute() as Promise<DbResult<T>>).then(onfulfilled, onrejected);
  }

  private async selectList(columns: string, alias: string): Promise<string> {
    const items = splitTopLevel(columns);
    const out: string[] = [];
    for (const item of items) {
      if (item === "*") {
        out.push(`${alias}.*`);
        continue;
      }
      const embed = /^([a-z_][a-z0-9_]*)\((.*)\)$/s.exec(item);
      if (!embed) {
        out.push(`${alias}.${ident(item)}`);
        continue;
      }
      const [, other, inner] = embed;
      const link = await fkLink(this.db, this.table, other);
      const cols = splitTopLevel(inner);
      const obj =
        cols.length === 1 && cols[0] === "*"
          ? "to_json(e)"
          : `json_build_object(${cols.map((c) => `'${ident(c).slice(1, -1)}', e.${ident(c)}`).join(", ")})`;
      const join = `e.${ident(link.remoteCol)} = ${alias}.${ident(link.localCol)}`;
      out.push(
        link.kind === "to_one"
          ? `(select ${obj} from public.${ident(other)} e where ${join}) as ${ident(other)}`
          : `coalesce((select json_agg(${obj}) from public.${ident(other)} e where ${join}), '[]'::json) as ${ident(other)}`,
      );
    }
    return out.join(", ");
  }

  private whereClause(push: (v: unknown) => string): string {
    return this.filters.length ? ` where ${this.filters.map((f) => f(push)).join(" and ")}` : "";
  }

  private shape(rows: any[], count: number | null): DbResult {
    if (this.singleMode) {
      if (rows.length === 1) return { data: rows[0], error: null, count };
      if (rows.length === 0 && this.singleMode === "maybe") return { data: null, error: null, count };
      return {
        data: null,
        error: {
          message: "JSON object requested, multiple (or no) rows returned",
          code: "PGRST116",
          details: `The result contains ${rows.length} rows`,
          hint: null,
        },
        count,
      };
    }
    return { data: rows, error: null, count };
  }

  private async execute(): Promise<DbResult> {
    try {
      const params: unknown[] = [];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const table = `public.${ident(this.table)}`;

      if (this.action === "select") {
        let count: number | null = null;
        const countParams: unknown[] = [];
        if (this.countExact) {
          const where = this.whereClause((v) => {
            countParams.push(v);
            return `$${countParams.length}`;
          });
          const res = await this.db.query(`select count(*)::int as n from ${table} t${where}`, countParams);
          count = res.rows[0]?.n ?? 0;
        }
        if (this.headOnly) return { data: null, error: null, count };
        const list = await this.selectList(this.columns, "t");
        let sql = `select ${list} from ${table} t${this.whereClause(push)}`;
        if (this.orders.length) sql += ` order by ${this.orders.join(", ")}`;
        if (this.limitN !== null) sql += ` limit ${this.limitN}`;
        if (this.offsetN !== null) sql += ` offset ${this.offsetN}`;
        const { rows } = await this.db.query(
          `select coalesce(json_agg(r), '[]'::json) as v from (${sql}) r`,
          params,
        );
        return this.shape(rows[0]?.v ?? [], count);
      }

      const types = this.action === "delete" ? new Map<string, string>() : await columnTypes(this.db, this.table);
      let mutation: string;

      if (this.action === "insert" || this.action === "upsert") {
        const cols = [...new Set(this.values.flatMap((v) => Object.keys(v)))];
        if (cols.length === 0) throw new Error("db-compat: insert without columns");
        const tuples = this.values.map(
          (row) =>
            `(${cols
              .map((c) => (c in row ? push(encodeValue(row[c], types.get(c))) : "default"))
              .join(", ")})`,
        );
        mutation = `insert into ${table} as t (${cols.map(ident).join(", ")}) values ${tuples.join(", ")}`;
        if (this.action === "upsert") {
          const conflict = this.upsertOpts.onConflict
            ? this.upsertOpts.onConflict.split(",").map((c) => ident(c.trim()))
            : await this.primaryKey();
          if (this.upsertOpts.ignoreDuplicates) {
            mutation += ` on conflict (${conflict.join(", ")}) do nothing`;
          } else {
            const updatable = cols.filter((c) => !conflict.includes(ident(c)));
            mutation += updatable.length
              ? ` on conflict (${conflict.join(", ")}) do update set ${updatable
                  .map((c) => `${ident(c)} = excluded.${ident(c)}`)
                  .join(", ")}`
              : ` on conflict (${conflict.join(", ")}) do nothing`;
          }
        }
      } else if (this.action === "update") {
        const row = this.values[0];
        const sets = Object.keys(row).map((c) => `${ident(c)} = ${push(encodeValue(row[c], types.get(c)))}`);
        if (sets.length === 0) throw new Error("db-compat: update without columns");
        mutation = `update ${table} as t set ${sets.join(", ")}${this.whereClause(push)}`;
      } else {
        mutation = `delete from ${table} as t${this.whereClause(push)}`;
      }

      if ((this.action === "update" || this.action === "delete") && this.filters.length === 0) {
        // supabase-js/PostgREST also refuses unfiltered UPDATE/DELETE.
        throw new Error("db-compat: refusing UPDATE/DELETE without a filter");
      }

      if (this.returning === null) {
        await this.db.query(mutation, params);
        return { data: null, error: null, count: null };
      }
      const returningCols = splitTopLevel(this.returning)
        .map((c) => (c === "*" ? "t.*" : `t.${ident(c)}`))
        .join(", ");
      const { rows } = await this.db.query(
        `with r as (${mutation} returning ${returningCols}) select coalesce(json_agg(r), '[]'::json) as v from r`,
        params,
      );
      return this.shape(rows[0]?.v ?? [], null);
    } catch (err) {
      return { data: null, error: toDbError(err), count: null };
    }
  }

  private async primaryKey(): Promise<string[]> {
    const { rows } = await this.db.query(
      `select a.attname from pg_index i
         join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = ('public.' || $1)::regclass and i.indisprimary`,
      [this.table],
    );
    if (rows.length === 0) throw new Error(`db-compat: ${this.table} has no primary key for upsert`);
    return rows.map((r) => ident(r.attname));
  }
}

export function createCompatClient(db: Queryable) {
  return {
    from: (table: string) => new QueryBuilder<any[]>(db, table),
    rpc: (fn: string, args: Record<string, unknown> = {}) => callRpc(db, fn, args),
  };
}
