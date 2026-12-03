import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3000);
const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const aiRequests = new Map();

async function readJson(req, maxBytes = 12000) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) throw new Error("Request body too large.");
  }
  return JSON.parse(body || "{}");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200).end(JSON.stringify({
      ok: true,
      service: "Solana AI Scanner API",
      message: "API is running. Use /health to check status and /api/wallet-activity?address=PUBLIC_SOLANA_WALLET to retrieve recent public wallet activity."
    }));
    return;
  }
  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200).end(JSON.stringify({ ok: true, service: "solana-ai-scanner-api" }));
    return;
  }
  if (url.pathname === "/api/ai-analysis" && req.method === "POST") {
    if (!GOOGLE_API_KEY) {
      res.writeHead(503).end(JSON.stringify({ error: "Gemini AI is not configured on the server yet. Add GOOGLE_API_KEY in Render." }));
      return;
    }

    const clientIp = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
    const now = Date.now();
    const recent = (aiRequests.get(clientIp) || []).filter(t => now - t < 60000);
    if (recent.length >= 3) {
      res.writeHead(429).end(JSON.stringify({ error: "AI analysis limit reached. Please wait one minute and try again." }));
      return;
    }
    recent.push(now);
    aiRequests.set(clientIp, recent);

    try {
      const input = await readJson(req);
      const token = input.token || {};
      const mint = String(token.address || "");
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
        res.writeHead(400).end(JSON.stringify({ error: "A valid public Solana token mint is required." }));
        return;
      }
      const snapshot = {
        name: String(token.name || "Unknown").slice(0, 80),
        symbol: String(token.symbol || "Unknown").slice(0, 24),
        address: mint,
        priceUsd: Number(token.priceUsd) || 0,
        liquidityUsd: Number(token.liquidityUsd) || 0,
        volume24hUsd: Number(token.volume24hUsd) || 0,
        change24hPct: Number(token.change24hPct) || 0,
        marketCapUsd: Number(token.marketCapUsd) || 0,
        fdvUsd: Number(token.fdvUsd) || 0,
        buys1h: Number(token.buys1h) || 0,
        sells1h: Number(token.sells1h) || 0,
        pairAgeHours: Number(token.pairAgeHours) || null
      };
      const prompt = [
        "You are the research assistant inside a Solana token screening dashboard.",
        "Analyze only the supplied market snapshot. It may be incomplete or delayed.",
        "Do not invent on-chain facts, holder concentration, contract safety, social sentiment, news, wallet activity, or future prices.",
        "Do not claim that you searched X or the web. State clearly that no external social or news feed is attached to this request.",
        "Give a concise assessment with: observed facts, positive signals, risk flags, missing checks, and a cautious overall view.",
        "Never promise profits or tell the user to buy. This is educational screening, not financial advice.",
        "Use plain language and distinguish supplied facts from your interpretation.",
        "Token snapshot: " + JSON.stringify(snapshot)
      ].join("\n\n");

      const endpoint = new URL(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`);
      endpoint.searchParams.set("key", GOOGLE_API_KEY);
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: "You are a careful crypto market research analyst. Be evidence-based and explicit about uncertainty." }] },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 700 }
        }),
        signal: AbortSignal.timeout(30000)
      });
      if (!upstream.ok) {
        const detail = await upstream.text();
        console.error("Gemini request failed:", upstream.status, detail.slice(0, 500));
        res.writeHead(502).end(JSON.stringify({ error: "Gemini provider request failed. Check the API key, free-tier availability, model and rate limits." }));
        return;
      }
      const data = await upstream.json();
      const analysis = data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("\n").trim();
      if (!analysis) {
        res.writeHead(502).end(JSON.stringify({ error: "Gemini returned an empty analysis." }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({
        model: GEMINI_MODEL,
        analysis,
        disclaimer: "AI interpretation of the supplied snapshot only. Not a prediction or investment recommendation."
      }));
    } catch (error) {
      const status = error.message === "Request body too large." ? 413 : 400;
      res.writeHead(status).end(JSON.stringify({
        error: error.name === "TimeoutError" || error.name === "AbortError"
          ? "Gemini analysis timed out. Please try again."
          : error.message === "Request body too large." ? error.message : "Could not process AI analysis request."
      }));
    }
    return;
  }

  if (url.pathname !== "/api/wallet-activity" || req.method !== "GET") {
    res.writeHead(404).end(JSON.stringify({ error: "Not found" }));
    return;
  }
  const address = url.searchParams.get("address") || "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    res.writeHead(400).end(JSON.stringify({ error: "A valid public Solana wallet address is required." }));
    return;
  }
  if (!HELIUS_API_KEY) {
    res.writeHead(503).end(JSON.stringify({ error: "Server Helius API key is not configured." }));
    return;
  }

  try {
    const endpoint = new URL(`https://api.helius.xyz/v0/addresses/${encodeURIComponent(address)}/transactions`);
    endpoint.searchParams.set("api-key", HELIUS_API_KEY);
    endpoint.searchParams.set("limit", "100");
    const upstream = await fetch(endpoint, { signal: AbortSignal.timeout(15000) });
    if (!upstream.ok) {
      res.writeHead(502).end(JSON.stringify({ error: "Transaction provider request failed.", status: upstream.status }));
      return;
    }
    const transactions = await upstream.json();
    const activity = Array.isArray(transactions) ? transactions.map(tx => ({
      signature: tx.signature,
      timestamp: tx.timestamp || null,
      type: tx.type || "UNKNOWN",
      source: tx.source || null,
      description: tx.description || "",
      tokenTransfers: (tx.tokenTransfers || []).map(t => ({
        mint: t.mint || null,
        tokenAmount: t.tokenAmount ?? null,
        fromUserAccount: t.fromUserAccount || null,
        toUserAccount: t.toUserAccount || null
      }))
    })) : [];
    res.writeHead(200).end(JSON.stringify({ address, count: activity.length, activity }));
  } catch {
    res.writeHead(504).end(JSON.stringify({ error: "Transaction provider timed out or could not be reached." }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Solana AI Scanner API listening on port ${PORT}`);
});
