// Runs in its own thread with its own database connection, to race other threads for claims.
import { parentPort, workerData } from "node:worker_threads";
import type { Principal } from "../src/api.ts";
import { openApp } from "../src/app.ts";

const { path, gate, principal, issues } = workerData as {
    path: string;
    gate: SharedArrayBuffer;
    principal: Principal;
    issues: string[];
};
const app = openApp({ dbPath: path, baseUrl: "https://issues.example.com" });
parentPort?.postMessage({ ready: true });
// Every thread waits here until the test lets them all go at once.
Atomics.wait(new Int32Array(gate), 0, 0);
const results = issues.map((issue) => {
    const r = app.api.call(principal, "127.0.0.1", "claimIssue", { workspace: "acme", issue });
    return { issue, status: r.status };
});
app.db.close();
parentPort?.postMessage({ results });
