import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

test("encrypted SQLite serves products and rejects SQL injection in login", () => {
  const directory = mkdtempSync(join(tmpdir(), "simvol-sqlite-test-"));
  const databasePath = join(directory, "app.sqlite");
  const apiPath = fileURLToPath(new URL("../api/[...path].js", import.meta.url));
  const script = `
    import { readFileSync } from "node:fs";
    const { default: handler } = await import(${JSON.stringify(pathToFileURL(apiPath).href)});
    async function request(path, method = "GET", body, cookie) {
      const response = {
        headers: {},
        writableEnded: false,
        setHeader(name, value) { this.headers[name] = value; },
        end(data) { this.data = data; this.writableEnded = true; },
      };
      await handler({
        url: path,
        method,
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          ...(cookie ? { cookie } : {}),
        },
        socket: {},
        body,
      }, response);
      return {
        status: response.statusCode,
        body: JSON.parse(response.data || "null"),
        cookie: response.headers["Set-Cookie"],
      };
    }
    const health = await request("/api/health");
    const products = await request("/api/products");
    const login = await request("/api/auth/login", "POST", {
      email: "' OR 1=1 --",
      password: "not-a-password",
    });
    const admin = await request("/api/auth/login", "POST", {
      email: process.env.LOCAL_ADMIN_EMAIL,
      password: process.env.LOCAL_ADMIN_PASSWORD,
    });
    if (health.status !== 200 || !health.body.ok) throw new Error("SQLite health check failed");
    if (products.status !== 200 || !products.body.products.length) throw new Error("Product seeding failed");
    if (login.status !== 401) throw new Error("Login accepted an injected email");
    if (admin.status !== 200 || !admin.cookie) throw new Error("Local admin login failed");
    const cookie = admin.cookie.split(";", 1)[0];
    const cartWrite = await request("/api/cart", "PUT", {
      items: [{ productId: products.body.products[0].id, quantity: 2 }],
    }, cookie);
    const cartRead = await request("/api/cart", "GET", undefined, cookie);
    if (cartWrite.status !== 200 || cartRead.body.items[products.body.products[0].id] !== 2) {
      throw new Error("SQLite transaction did not persist the cart");
    }
    const header = readFileSync(process.env.SQLITE_PATH).subarray(0, 16).toString("ascii");
    if (header === "SQLite format 3") throw new Error("SQLite database is not encrypted");
  `;

  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "development",
        LOCAL_DEV_ADMIN: "true",
        LOCAL_ADMIN_EMAIL: "admin@localhost.test",
        LOCAL_ADMIN_PASSWORD: "test-password-only",
        SQLITE_PATH: databasePath,
        SQLITE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        JWT_SECRET: "0123456789abcdef0123456789abcdef",
        PAYMENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    });

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
