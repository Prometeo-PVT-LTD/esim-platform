import { createServer } from "node:http";
import { check } from "./check.js";

const behaviour = check();

createServer((req, res) => {
  res.statusCode = req.url === "/health" && behaviour !== "api-unhealthy" ? 200 : 503;
  res.end();
}).listen(5100);
