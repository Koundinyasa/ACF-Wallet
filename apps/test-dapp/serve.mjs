// Minimal static server for the test dApp (content scripts don't run on file:// by default).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 5173);

createServer(async (req, res) => {
  try {
    const html = await readFile(join(dir, "index.html"));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  } catch {
    res.writeHead(500).end("error");
  }
}).listen(port, "127.0.0.1", () => console.log(`Test dApp on http://127.0.0.1:${port}`));
