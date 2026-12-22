import http from "node:http";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
const app = process.argv[2];
const exe = `${app}/Contents/MacOS/${readdirSync(`${app}/Contents/MacOS`)[0]}`;
const cors = { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" };
let child;
const done = new Promise(resolve => {
  http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") return res.writeHead(204, { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "content-type" }).end();
    let body = ""; for await (const c of req) body += c;
    res.writeHead(204, cors).end();
    if (req.url === "/result") resolve(JSON.parse(body));
  }).listen(47185, "127.0.0.1", () => { child = spawn(exe, [], { stdio: "ignore" }); });
});
const result = await Promise.race([done, new Promise(r => setTimeout(() => r({ error: "timeout_30s" }), 30000))]);
console.log(JSON.stringify(result, null, 2));
child?.kill(); process.exit(0);
