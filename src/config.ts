import { join, resolve } from "node:path";

export interface Config {
    dataDir: string;
    dbPath: string;
    baseUrl: string;
    host: string;
    port: number;
    trustProxy: boolean;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export function dataDir(env: Env): string {
    return resolve(env.ISSUEFOLD_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "issuefold.db");
}

export function loadConfig(env: Env): Config {
    const raw = (env.ISSUEFOLD_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`ISSUEFOLD_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "ISSUEFOLD_BASE_URL must be an origin such as https://issues.example.com, without a path",
        );
    }
    const port = Number(env.ISSUEFOLD_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new ConfigError("ISSUEFOLD_PORT must be a port number");
    return {
        dataDir: dataDir(env),
        dbPath: dbPath(env),
        baseUrl: base.origin,
        host: env.ISSUEFOLD_HOST || "127.0.0.1",
        port,
        trustProxy: ["1", "true", "yes"].includes((env.ISSUEFOLD_TRUST_PROXY ?? "").toLowerCase()),
    };
}
