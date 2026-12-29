import { check } from "./check.js";

const behaviour = check();

setInterval(() => undefined, 1000);
if (behaviour === "worker-crashes") setTimeout(() => process.exit(1), 300);
