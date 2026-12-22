// A small web service that can be broken on purpose. See demo.ts.
import { createServer } from "node:http";
import { connect } from "node:net";

for (let i = 1; i <= 40; i++) console.log(`[boot] registered route /api/v1/resource-${i}`);

switch (process.env.BREAK) {
  case "config":
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
    break;
  case "memory": {
    const cache = [];
    setInterval(() => cache.push(Buffer.alloc(16 * 1024 * 1024, 1)), 20);
    break;
  }
  case "database":
    connect(5432, "127.0.0.1"); // nothing listens here
    break;
  case "module":
    await import("./generated/client.js");
    break;
}

// Prices now come from the pricing service
const pricingUrl = process.env.PRICING_URL;
if (!pricingUrl) throw new Error("PRICING_URL is not set");

const port = process.env.BREAK === "port" ? 3000 : 8080;
createServer((_, res) => res.end("ok")).listen(port, () => console.log(`listening on ${port}`));
