import { test } from "node:test";
import assert from "node:assert/strict";

import { ActionFailedError, WalletClient, type Eip1193Provider } from "../src/index.ts";
import { onChain } from "../src/common.ts";

const WALLET = "0x00000000000000000000000000000000000000aa";
const SIGNATURE = "0x" + "11".repeat(65);

/**
 * Privy's embedded EIP-1193 provider (@privy-io/react-auth 3.52): it handles only the methods below,
 * rejects a switch to a chain the app has not configured with 4901, and sends anything else
 * (wallet_sendCalls, wallet_addEthereumChain) to the chain's RPC node.
 */
function privyWallet(configured: string[], opts: { nodeError?: object; reject?: string } = {}) {
  let chainId = configured[0];
  const seen: string[] = [];
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      seen.push(method);
      if (opts.reject === method) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      switch (method) {
        case "eth_chainId":
          return chainId;
        case "wallet_switchEthereumChain": {
          chainId = (params as [{ chainId: string }])[0].chainId;
          if (!configured.includes(chainId)) throw Object.assign(new Error(`Unsupported chainId ${Number(chainId)}`), { code: 4901 });
          return null;
        }
        case "eth_signTypedData_v4":
        case "personal_sign":
          return SIGNATURE;
        case "eth_sendTransaction":
          if (!configured.includes(chainId)) throw new Error(`Chain ID ${Number(chainId)} is not supported`);
          return "0xhash" + seen.length;
      }
      throw Object.assign(new Error(`node refused ${method}`), opts.nodeError ?? { code: -32601 });
    },
  };
  return { provider, seen, chain: () => chainId };
}

function fakeFetch(first: object, done: object) {
  const bodies: unknown[] = [];
  const impl = async (url: string, init?: RequestInit) => {
    bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
    const body = url.endsWith("/v3/actions") ? first : done;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { impl, bodies };
}

const hlApproval = {
  id: "s1",
  type: "setup",
  status: "needs_signature",
  request: { method: "eth_signTypedData_v4", params: [WALLET, "{}"] },
  chainId: "0xa4b1",
  venue: "hyperliquid",
  description: "Allow Kairos to place Hyperliquid trades for you",
  result: null,
  error: null,
};
const pfApprovals = {
  id: "s1",
  type: "setup",
  status: "needs_signature",
  request: { method: "wallet_sendCalls", params: [{ version: "2.0.0", chainId: "0x38", from: WALLET, atomicRequired: false, calls: [{}, {}] }] },
  chainId: "0x38",
  fallbackRequests: [
    { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1", data: "0x", value: "0x0" }] },
    { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x2", data: "0x", value: "0x0" }] },
  ],
  venue: "predictfun",
  description: "Approve Predict.fun trading",
  result: null,
  error: null,
};
const setupDone = { id: "s1", type: "setup", status: "done", request: null, description: null, result: { ready: true, venues: {} }, error: null };

test("privy: a signature step on a chain the app has not configured is still signed, and the wallet is put back", async () => {
  const { provider, seen, chain } = privyWallet(["0x89"]);
  const { impl, bodies } = fakeFetch(hlApproval, setupDone);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await client.setup(WALLET, { venues: ["hyperliquid"] });
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain", "eth_chainId", "wallet_switchEthereumChain", "eth_signTypedData_v4"]);
  assert.deepEqual(bodies[1], { signature: SIGNATURE });
  assert.equal(chain(), "0x89");
});

test("privy: after signing on a refused chain, a transaction on it still fails before anything is sent", async () => {
  const { provider, seen } = privyWallet(["0x89"]);
  const hl = fakeFetch(hlApproval, setupDone);
  await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: hl.impl }).setup(WALLET, { venues: ["hyperliquid"] });
  const bnbApprovals = { ...pfApprovals, chainId: "0xa4b1" };
  const pf = fakeFetch(bnbApprovals, setupDone);
  seen.length = 0;
  await assert.rejects(
    new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: pf.impl }).setup(WALLET, { venues: ["predictfun"] }),
    (e: { code?: number }) => e.code === 4901,
  );
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain"]);
  assert.equal(pf.bodies.length, 1, "no answer is posted");
});

test("privy: wallet_sendCalls falls back to one transaction each, whatever error the node returns", async () => {
  for (const nodeError of [{ code: -32601 }, { code: -32600 }, { code: -32004 }, { code: -1 }, {}]) {
    const { provider, seen } = privyWallet(["0x89", "0x38"], { nodeError });
    const { impl, bodies } = fakeFetch(pfApprovals, setupDone);
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
    await client.setup(WALLET, { venues: ["predictfun"] });
    assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain", "wallet_sendCalls", "eth_sendTransaction", "eth_sendTransaction"], JSON.stringify(nodeError));
    assert.deepEqual(bodies[1], { result: ["0xhash4", "0xhash5"] });
  }
});

test("privy: a transaction on a chain the app has not configured fails before anything is sent", async () => {
  const { provider, seen } = privyWallet(["0x89"]);
  const { impl, bodies } = fakeFetch(pfApprovals, setupDone);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await assert.rejects(client.setup(WALLET, { venues: ["predictfun"] }), (e: { code?: number }) => e.code === 4901);
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain"]);
  assert.equal(bodies.length, 1, "no answer is posted");
});

test("a user who declines the batch gets no one-by-one fallback, whichever way the wallet says so", async () => {
  for (const decline of [{ code: 4001 }, { code: 5000, message: "User rejected." }, { code: 5750 }, { message: "User denied transaction signature" }]) {
    const seen: string[] = [];
    const provider: Eip1193Provider = {
      async request({ method }) {
        seen.push(method);
        if (method === "eth_chainId") return "0x38";
        if (method === "wallet_sendCalls") throw Object.assign(new Error(decline.message ?? "no"), decline);
        return "0xhash";
      },
    };
    const { impl, bodies } = fakeFetch(pfApprovals, setupDone);
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
    await assert.rejects(client.setup(WALLET, { venues: ["predictfun"] }));
    assert.deepEqual(seen, ["eth_chainId", "wallet_sendCalls"], JSON.stringify(decline));
    assert.equal(bodies.length, 1, "no answer is posted");
  }
});

test("an abort while the batch is failing sends none of the fallback transactions", async () => {
  const controller = new AbortController();
  const seen: string[] = [];
  const provider: Eip1193Provider = {
    async request({ method }) {
      seen.push(method);
      if (method === "eth_chainId") return "0x38";
      if (method === "wallet_sendCalls") {
        controller.abort(new Error("stopped"));
        throw Object.assign(new Error("node refused"), { code: -32601 });
      }
      return "0xhash";
    },
  };
  const { impl } = fakeFetch(pfApprovals, setupDone);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await assert.rejects(client.setup(WALLET, { venues: ["predictfun"], signal: controller.signal }));
  assert.deepEqual(seen, ["eth_chainId", "wallet_sendCalls"]);
});

test("a failed eth_sendTransaction request only falls back when the wallet lacks the method", async () => {
  const sendTx = { ...pfApprovals, request: pfApprovals.fallbackRequests[0] };
  for (const [error, fallsBack] of [[{ code: -32000, message: "nonce too low" }, false], [{ code: 4200 }, true]] as const) {
    const seen: string[] = [];
    let first = true;
    const provider: Eip1193Provider = {
      async request({ method }) {
        seen.push(method);
        if (method === "eth_chainId") return "0x38";
        if (method === "eth_sendTransaction" && first) {
          first = false;
          throw Object.assign(new Error(error.message ?? "unsupported"), error);
        }
        return "0xhash";
      },
    };
    const { impl } = fakeFetch(sendTx, setupDone);
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
    const run = client.setup(WALLET, { venues: ["predictfun"] });
    if (fallsBack) await run;
    else await assert.rejects(run);
    assert.equal(seen.filter((m) => m === "eth_sendTransaction").length, fallsBack ? 3 : 1, JSON.stringify(error));
  }
});

test("a user who declines the chain switch is never asked to sign", async () => {
  const { provider, seen } = privyWallet(["0x89", "0xa4b1"], { reject: "wallet_switchEthereumChain" });
  const { impl } = fakeFetch(hlApproval, setupDone);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await assert.rejects(client.setup(WALLET, { venues: ["hyperliquid"] }), (e: unknown) => !(e instanceof ActionFailedError) && (e as { code?: number }).code === 4001);
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain"]);
});

test("onChain: only signature-only work proceeds past a failed switch", async () => {
  // Privy reports the refused chain as active afterwards, so each case starts from a fresh wallet.
  assert.equal(await onChain(privyWallet(["0x89"]).provider, "0x38", async () => "signed", undefined, { signatureOnly: true }), "signed");
  await assert.rejects(
    onChain(privyWallet(["0x89"]).provider, "0x38", async () => "sent"),
    (e: { code?: number }) => e.code === 4901,
  );
});
