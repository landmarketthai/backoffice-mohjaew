// Integration test for the PostgREST-compatible data layer against a real
// PostgreSQL database with all booking/payment migrations applied.
// Run via: npm run test:pg:embedded   (or PG_INTEGRATION_URL=... npm run test:pg)
//
// Proves, through the same calls the app makes:
//   - create_booking keeps double-booking protection when called concurrently
//   - RPC results have PostgREST's shapes (scalar / row object / array)
//   - embeds, counts, single/maybeSingle, or(), in(), not(), range, upsert
//   - json/jsonb and array columns are encoded correctly
import assert from "node:assert/strict";
import pg from "pg";
import { createCompatClient } from "./postgrest-compat.ts";

const url = process.env.PG_INTEGRATION_URL;
if (!url) {
  console.log("postgrest-compat integration: PG_INTEGRATION_URL not set, skipping");
  process.exit(0);
}
if (!/(^|[_-])(test|ci)([_-]|$)/i.test(new URL(url).pathname.slice(1))) {
  console.error("refusing: PG_INTEGRATION_URL database is not clearly a disposable test database");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 4 });
const db = createCompatClient(pool);

try {
  // Future-dated slot with room for exactly one booking.
  const date = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  const slotRes = await db
    .from("booking_slots")
    .insert({ booking_date: date, start_time: "13:00", end_time: "16:00", label: "compat test", capacity: 1, is_open: true })
    .select("id, booking_date, capacity")
    .single();
  assert.equal(slotRes.error, null, JSON.stringify(slotRes.error));
  const slotId: string = slotRes.data.id;
  assert.equal(slotRes.data.booking_date, date, "date columns come back as YYYY-MM-DD strings");

  const bookingArgs = (phone: string, key: string) => ({
    p_slot_id: slotId,
    p_source: "website",
    p_nickname: "Compat",
    p_phone: phone,
    p_consultation_topic: "test",
    p_birth_date_text: "1 มกราคม 2540",
    p_hold_minutes: 30,
    p_idempotency_key: key,
  });

  // Two customers race for the last seat: exactly one wins.
  const [a, b] = await Promise.all([
    db.rpc("create_booking", bookingArgs("0811111111", "compat-a")),
    db.rpc("create_booking", bookingArgs("0822222222", "compat-b")),
  ]);
  const winners = [a, b].filter((r) => r.error === null);
  const losers = [a, b].filter((r) => r.error !== null);
  assert.equal(winners.length, 1, "exactly one concurrent booking succeeds");
  assert.match(losers[0].error!.message, /slot_full/, "the other gets slot_full");
  assert.equal(losers[0].error!.code, "P0001", "raise exception surfaces SQLSTATE like PostgREST");
  const booking = winners[0].data;
  assert.equal(typeof booking, "object", "row-returning RPC gives an object");
  assert.equal(booking.slot_id, slotId);
  assert.match(booking.hold_expires_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?\+00:00$/, "timestamptz in PostgREST JSON form");

  // Idempotent retry returns the same booking, not a second one.
  const winnerKey = a.error === null ? "compat-a" : "compat-b";
  const winnerPhone = a.error === null ? "0811111111" : "0822222222";
  const retry = await db.rpc("create_booking", bookingArgs(winnerPhone, winnerKey));
  assert.equal(retry.error, null);
  assert.equal(retry.data.id, booking.id);

  // Embed (many-to-one through bookings.slot_id) + single().
  const emb = await db
    .from("bookings")
    .select("id, status, booking_slots(booking_date, label)")
    .eq("id", booking.id)
    .single();
  assert.equal(emb.error, null);
  assert.deepEqual(emb.data.booking_slots, { booking_date: date, label: "compat test" });

  // count head.
  const cnt = await db.from("bookings").select("id", { count: "exact", head: true }).eq("slot_id", slotId);
  assert.equal(cnt.error, null);
  assert.equal(cnt.count, 1);
  assert.equal(cnt.data, null);

  // single vs maybeSingle with no rows.
  const none = "00000000-0000-0000-0000-000000000000";
  const maybe = await db.from("bookings").select("id").eq("id", none).maybeSingle();
  assert.deepEqual([maybe.data, maybe.error], [null, null]);
  const single = await db.from("bookings").select("id").eq("id", none).single();
  assert.equal(single.error?.code, "PGRST116");

  // or() admin search, in(), order + range, count exact with data.
  const search = await db
    .from("bookings")
    .select("id, nickname, booking_slots(booking_date)", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(0, 9)
    .or(`nickname.ilike.%ompa%,phone.ilike.%zzz%,id.ilike.${booking.id.slice(0, 8)}%`);
  assert.equal(search.error, null, JSON.stringify(search.error));
  assert.ok(search.data.some((r: { id: string }) => r.id === booking.id));
  assert.ok((search.count ?? 0) >= 1);
  const inRes = await db.from("bookings").select("id").in("id", [booking.id, none]);
  assert.deepEqual(inRes.data.map((r: { id: string }) => r.id), [booking.id]);

  // Scalar RPC.
  const hit1 = await db.rpc("record_rate_hit", { p_bucket: "compat-test", p_window_seconds: 60 });
  const hit2 = await db.rpc("record_rate_hit", { p_bucket: "compat-test", p_window_seconds: 60 });
  assert.deepEqual([hit1.data, hit2.data], [1, 2], "scalar RPC returns a JSON number");

  // Set-returning RPC shows the slot as full.
  const open = await db.rpc("get_open_slots", { p_date: date });
  assert.equal(open.error, null);
  assert.ok(Array.isArray(open.data));
  const mine = open.data.find((s: { id: string }) => s.id === slotId);
  assert.ok(!mine || mine.remaining === 0, "full slot is not offered with seats left");

  // Status transition through the scoped RPC (same call as admin actions).
  const tr = await db.rpc("transition_slot_booking_scoped", {
    p_booking_id: booking.id,
    p_to: "cancelled",
    p_delivery_scope: "preview",
  });
  assert.equal(tr.error, null, JSON.stringify(tr.error));
  const after = await db.from("bookings").select("status").eq("id", booking.id).single();
  assert.equal(after.data.status, "cancelled");

  // update ... returning, not(is null), upsert on the new token table.
  const exp = new Date(Date.now() + 60_000).toISOString();
  const up1 = await db.from("admin_login_tokens").upsert({ token_hash: "compat", email: "a@x.test", expires_at: exp }, { onConflict: "token_hash" });
  assert.equal(up1.error, null, JSON.stringify(up1.error));
  const up2 = await db.from("admin_login_tokens").upsert({ token_hash: "compat", email: "b@x.test", expires_at: exp }).select("email").single();
  assert.equal(up2.data.email, "b@x.test", "upsert defaults to primary key conflict target");
  const used = await db.from("admin_login_tokens").update({ used_at: new Date().toISOString() }).eq("token_hash", "compat").select("token_hash");
  assert.equal(used.data.length, 1);
  const notNull = await db.from("admin_login_tokens").select("token_hash").not("used_at", "is", null).eq("token_hash", "compat");
  assert.equal(notNull.data.length, 1);
  const dup = await db.from("admin_login_tokens").insert({ token_hash: "compat", email: "c@x.test", expires_at: exp });
  assert.equal(dup.error?.code, "23505", "unique violations keep their SQLSTATE");

  // json/jsonb and array encoding.
  await pool.query("create table public.compat_test_scratch (id serial primary key, payload jsonb, list jsonb, tags text[])");
  try {
    const ins = await db
      .from("compat_test_scratch")
      .insert([{ payload: { a: 1 }, list: [1, "two"], tags: ["x", "y"] }, { payload: null, tags: [] }])
      .select("*");
    assert.equal(ins.error, null, JSON.stringify(ins.error));
    assert.deepEqual(ins.data[0], { id: 1, payload: { a: 1 }, list: [1, "two"], tags: ["x", "y"] });
    assert.deepEqual(ins.data[1].list, null);
    const unfiltered = await db.from("compat_test_scratch").delete();
    assert.match(unfiltered.error?.message ?? "", /without a filter/, "unfiltered delete is refused");
  } finally {
    await pool.query("drop table public.compat_test_scratch");
  }

  // Unknown RPC arguments are reported, not silently ignored.
  const bad = await db.rpc("get_open_slots", { p_nope: 1 });
  assert.equal(bad.error?.code, "PGRST202");

  console.log("postgrest-compat integration: all checks passed");
} finally {
  await pool.end();
}
