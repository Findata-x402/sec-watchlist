// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, PaymentRefused, PaymentUncertain } from "../src/client.js";
import { MemoryLedger } from "../src/ledger.js";
import { fakeApi, fakePayer, makeClient, PAY_TO } from "./helpers/fake.js";

test("a free route answers directly, with the identifying headers and no payment", async () => {
  const api = fakeApi();
  api.state.routes["/resolve?q=AAPL"] = { body: { candidates: [{ id: "us_AAPL" }] } };
  const { client } = makeClient(api);
  const res = await client.get("/resolve?q=AAPL");
  assert.equal(res.kind, "ok");
  assert.deepEqual(/** @type {any} */ (res).data.candidates[0], { id: "us_AAPL" });
  assert.equal(client.receipts.length, 0);
  assert.match(api.state.seen[0].headers["user-agent"], /^findata-watch\//);
  assert.equal(api.state.seen[0].headers["x-findata-session"], "test-session");
});

test("a paid route is paid once, on Base, to findata, and counted", async () => {
  const api = fakeApi();
  api.state.routes["/company/us_AAPL/verdict"] = { price: "1000", body: { verdict: "healthy" }, etag: '"v1"' };
  const payer = fakePayer();
  const { client, budget } = makeClient(api, { payer });
  const res = await client.get("/company/us_AAPL/verdict");
  assert.equal(res.kind, "ok");
  assert.equal(/** @type {any} */ (res).data.verdict, "healthy");
  assert.equal(/** @type {any} */ (res).etag, '"v1"');
  assert.deepEqual(/** @type {any} */ (res).paid, { atomic: 1000n, transaction: "0xfeed" });
  assert.deepEqual(client.receipts, [{ route: "GET /company/us_AAPL/verdict", atomic: 1000n, transaction: "0xfeed" }]);
  assert.equal(budget.spent, 1000n);
  // The Solana option is listed first by the fake API: Base is picked whatever the order.
  assert.equal(payer.signed[0].accepted.network, "eip155:8453");
  assert.equal(payer.signed[0].accepted.payTo, PAY_TO);
  assert.deepEqual(api.state.seen.map((s) => s.paid), [false, true]);
});

test("a 402 naming another address is refused before anything is signed", async () => {
  const api = fakeApi();
  api.state.payTo = "0x000000000000000000000000000000000000dEaD";
  api.state.routes["/company/us_AAPL/verdict"] = { price: "1000" };
  const payer = fakePayer();
  const { client, budget } = makeClient(api, { payer });
  await assert.rejects(client.get("/company/us_AAPL/verdict"), (err) => err instanceof PaymentRefused && /is not the expected/.test(err.message));
  assert.equal(payer.signed.length, 0);
  assert.equal(budget.spent, 0n);
  assert.equal(budget.reserved, 0n);
  assert.equal(api.state.seen.length, 1);
});

test("a price above the per-call cap is refused, nothing is signed", async () => {
  const api = fakeApi();
  api.state.routes["/compare"] = { price: "200000" };
  const payer = fakePayer();
  const { client } = makeClient(api, { payer });
  await assert.rejects(client.get("/compare?ids=A,B"), /above the per-call cap/);
  assert.equal(payer.signed.length, 0);
});

test("a payload signed for another amount is never sent", async () => {
  const api = fakeApi();
  api.state.routes["/company/us_AAPL/verdict"] = { price: "1000" };
  const { client, budget } = makeClient(api, { payer: fakePayer({ tamper: (p) => (p.payload.authorization.value = "999999") }) });
  await assert.rejects(client.get("/company/us_AAPL/verdict"), /refused after signing, nothing was sent/);
  assert.deepEqual(api.state.seen.map((s) => s.paid), [false]);
  assert.equal(budget.reserved, 0n);
});

test("the run cap stops the spending, and a refused payment leaves no reservation", async () => {
  const api = fakeApi();
  api.state.routes["/company/us_AAPL/brief"] = { price: "25000" };
  const { client, budget } = makeClient(api, { env: { FINDATA_MAX_USD_PER_RUN: "0.06" } });
  await client.get("/company/us_AAPL/brief");
  await client.get("/company/us_AAPL/brief");
  await assert.rejects(client.get("/company/us_AAPL/brief"), (err) => err instanceof PaymentRefused && /run budget reached/.test(err.message));
  assert.equal(budget.spent, 50_000n);
  assert.equal(budget.reserved, 0n);
  assert.equal(client.spent, 50_000n);
});

test("the day cap counts what earlier runs paid", async () => {
  const api = fakeApi();
  api.state.routes["/company/us_AAPL/brief"] = { price: "25000" };
  const { client } = makeClient(api, { env: { FINDATA_MAX_USD_PER_DAY: "0.04" }, ledger: new MemoryLedger(20_000n) });
  await assert.rejects(client.get("/company/us_AAPL/brief"), /daily budget reached/);
});

test("--dry-run pays nothing and reports the price announced by the 402", async () => {
  const api = fakeApi();
  api.state.routes["/compare"] = { price: "8000" };
  const payer = fakePayer();
  const { client } = makeClient(api, { payer, dryRun: true });
  const res = await client.get("/compare?ids=us_AAPL,us_MSFT");
  assert.deepEqual(res, { kind: "quote", priceAtomic: 8000n });
  assert.equal(payer.signed.length, 0);
  assert.equal(client.quoted, 8000n);
  assert.equal(client.pays, false);
});

test("without a wallet a paid route is a quote, never an error", async () => {
  const api = fakeApi();
  api.state.routes["/compare"] = { price: "8000" };
  const { client } = makeClient(api, { payer: null });
  assert.equal((await client.get("/compare?ids=us_AAPL,us_MSFT")).kind, "quote");
});

test("an unchanged answer is a free 304 when its ETag is sent back", async () => {
  const api = fakeApi();
  api.state.routes["/compare"] = { price: "8000", etag: '"abc"', body: { companies: [] } };
  const { client } = makeClient(api);
  const first = await client.get("/compare?ids=us_AAPL,us_MSFT");
  const again = await client.get("/compare?ids=us_AAPL,us_MSFT", { etag: /** @type {any} */ (first).etag });
  assert.deepEqual(again, { kind: "not_modified" });
  assert.equal(client.receipts.length, 1);
  // The ETag is not sent with the paid retry: a paid request must come back with its body.
  assert.equal(api.state.seen.filter((s) => s.paid).every((s) => !("if-none-match" in s.headers)), true);
});

test("an API error is free and says so", async () => {
  const api = fakeApi();
  api.state.routes["/company/NOPE/verdict"] = { status: 404 };
  const { client, budget } = makeClient(api);
  await assert.rejects(client.get("/company/NOPE/verdict"), (err) => err instanceof ApiError && err.status === 404 && /nothing was charged/.test(err.message));
  assert.equal(budget.spent, 0n);
});

test("a payment the API rejects or answers with an error is not counted", async () => {
  for (const mode of /** @type {const} */ (["reject", "error"])) {
    const api = fakeApi();
    api.state.onPayment = mode;
    api.state.routes["/company/us_AAPL/verdict"] = { price: "1000" };
    const { client, budget } = makeClient(api);
    await assert.rejects(client.get("/company/us_AAPL/verdict"), /nothing was charged/);
    assert.equal(budget.spent, 0n, mode);
    assert.equal(budget.reserved, 0n, mode);
    assert.equal(client.receipts.length, 0, mode);
  }
});

test("a payment that left without an answer counts in the budgets", async () => {
  const api = fakeApi();
  api.state.onPayment = "drop";
  api.state.routes["/company/us_AAPL/verdict"] = { price: "1000" };
  const { client, budget } = makeClient(api);
  await assert.rejects(client.get("/company/us_AAPL/verdict"), (err) => err instanceof PaymentUncertain && /may have been settled/.test(err.message));
  assert.equal(budget.spent, 1000n);
  assert.equal(budget.reserved, 0n);
  assert.deepEqual(client.receipts, [{ route: "GET /company/us_AAPL/verdict", atomic: 1000n }]);
});

test("a 429 waits Retry-After once, then goes on", async () => {
  const api = fakeApi();
  api.state.rateLimited = 1;
  api.state.routes["/changes"] = { body: { changes: [] } };
  const { client, slept } = makeClient(api);
  assert.equal((await client.get("/changes?since=2026-12-01")).kind, "ok");
  assert.deepEqual(slept, [2000]);
});
