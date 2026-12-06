import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3-multiple-ciphers";
import { products as initialProducts } from "../src/data/products.js";

const scrypt = promisify(scryptCallback);
const root = fileURLToPath(new URL("../", import.meta.url));
export const adminEmail = "simvol-sporta@yandex.ru";
export const localAdminEmail = (process.env.LOCAL_ADMIN_EMAIL || "").trim().toLowerCase();

export function isLocalDevelopment() {
  return process.env.NODE_ENV === "development" && process.env.LOCAL_DEV_ADMIN === "true";
}

function sqliteEncryptionKey() {
  const value = process.env.SQLITE_ENCRYPTION_KEY || "";
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("SQLITE_ENCRYPTION_KEY must be 32 random bytes encoded as 64 hexadecimal characters");
  }
  return value;
}

function sqlitePath() {
  const configuredPath = process.env.SQLITE_PATH || "data/sport-symbol.sqlite";
  if (configuredPath === ":memory:") return configuredPath;
  return resolve(root, configuredPath);
}

let connection;
let schemaPromise;
let lockQueue = Promise.resolve();
let activeTransaction;
let releaseTransactionLock;

function normalizedSql(sql) {
  return sql.replace(/\$\d+/g, "?");
}

function runSql(sql, values) {
  const statement = connection.prepare(normalizedSql(sql));
  const indexes = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]) - 1);
  const parameters = indexes.length ? indexes.map((index) => values[index]) : values;
  if (statement.reader) {
    const rows = statement.all(...parameters);
    return { rows, rowCount: rows.length };
  }
  const result = statement.run(...parameters);
  return { rows: [], rowCount: result.changes };
}

async function acquireLock() {
  const previous = lockQueue;
  let release;
  lockQueue = new Promise((resolveLock) => { release = resolveLock; });
  await previous;
  return release;
}

async function query(sql, values = [], owner) {
  const command = sql.trim().split(/\s+/, 1)[0].toUpperCase();
  if (owner && command === "BEGIN") {
    const release = await acquireLock();
    activeTransaction = owner;
    releaseTransactionLock = release;
    try {
      connection.exec("BEGIN IMMEDIATE");
      return { rows: [], rowCount: 0 };
    } catch (error) {
      activeTransaction = undefined;
      releaseTransactionLock = undefined;
      release();
      throw error;
    }
  }

  if (owner && activeTransaction === owner) {
    try {
      if (command === "COMMIT" || command === "ROLLBACK") {
        connection.exec(command);
        return { rows: [], rowCount: 0 };
      }
      return runSql(sql, values);
    } finally {
      if (command === "COMMIT" || command === "ROLLBACK") {
        activeTransaction = undefined;
        const release = releaseTransactionLock;
        releaseTransactionLock = undefined;
        release();
      }
    }
  }

  if (owner) throw new Error("SQLite transaction is not active");
  const release = await acquireLock();
  try {
    return runSql(sql, values);
  } finally {
    release();
  }
}

function openDatabase() {
  const path = sqlitePath();
  if (process.env.NODE_ENV === "production" && path === ":memory:") {
    throw new Error("An on-disk SQLITE_PATH is required in production");
  }
  process.umask(0o077);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new Database(path);
  try {
    database.pragma("cipher='sqlcipher'");
    database.pragma(`key = "x'${sqliteEncryptionKey()}'"`);
    database.pragma("foreign_keys = ON");
    database.pragma("busy_timeout = 5000");
    database.pragma("journal_mode = WAL");
    database.pragma("synchronous = NORMAL");
    database.prepare("SELECT count(*) FROM sqlite_master").get();
    if (path !== ":memory:") {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        try {
          chmodSync(file, 0o600);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export async function db() {
  sqliteEncryptionKey();
  if (process.env.LOCAL_DEV_ADMIN === "true" && !isLocalDevelopment()) {
    throw new Error("LOCAL_DEV_ADMIN is only available in development");
  }
  if (isLocalDevelopment()) {
    const password = process.env.LOCAL_ADMIN_PASSWORD || "";
    if (!localAdminEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(localAdminEmail) ||
      password.length < 10 || password.length > 128) {
      throw new Error("Local admin mode requires LOCAL_ADMIN_EMAIL and a 10-128 character LOCAL_ADMIN_PASSWORD");
    }
  }
  if (!connection) connection = openDatabase();
  if (!schemaPromise) {
    schemaPromise = (async () => {
      connection.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('admin', 'customer')),
          email_verified INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS products (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL,
          category_name TEXT NOT NULL,
          price INTEGER NOT NULL CHECK (price >= 0),
          unit TEXT NOT NULL DEFAULT 'за шт.',
          badge TEXT NOT NULL DEFAULT '',
          visual TEXT NOT NULL DEFAULT 'cup',
          background TEXT NOT NULL DEFAULT 'linear-gradient(145deg,#ede7db,#d6c6ab)',
          image_url TEXT,
          image_urls TEXT NOT NULL DEFAULT '[]',
          variants TEXT NOT NULL DEFAULT '[]',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS cart_items (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          product_id TEXT NOT NULL REFERENCES products(id),
          variant TEXT NOT NULL DEFAULT '',
          quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (user_id, product_id, variant)
        );
        CREATE TABLE IF NOT EXISTS user_favorites (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (user_id, product_id)
        );
        CREATE TABLE IF NOT EXISTS orders (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id),
          email TEXT NOT NULL,
          customer_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          items TEXT NOT NULL,
          total INTEGER NOT NULL CHECK (total > 0),
          status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'canceled', 'failed')),
          provider_payment_id TEXT UNIQUE,
          idempotency_key TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS payment_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          shop_id TEXT NOT NULL,
          encrypted_secret TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          bucket TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL,
          reset_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_codes (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          purpose TEXT NOT NULL CHECK (purpose IN ('verify-email', 'reset-password')),
          code_hash TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS auth_codes_email_purpose_idx
          ON auth_codes(email, purpose, created_at DESC);
        CREATE INDEX IF NOT EXISTS cart_items_user_idx ON cart_items(user_id);
        CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id, created_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS orders_user_idempotency_idx
          ON orders(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      `);
      connection.exec("BEGIN IMMEDIATE");
      try {
        const productColumns = connection.prepare("PRAGMA table_info(products)").all();
        if (!productColumns.some((column) => column.name === "image_urls")) {
          connection.exec("ALTER TABLE products ADD COLUMN image_urls TEXT NOT NULL DEFAULT '[]'");
        }
        if (!productColumns.some((column) => column.name === "sort_order")) {
          connection.exec("ALTER TABLE products ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
          const orderedProducts = connection.prepare("SELECT id FROM products ORDER BY created_at, id").all();
          const updateOrder = connection.prepare("UPDATE products SET sort_order = ? WHERE id = ?");
          orderedProducts.forEach((product, index) => updateOrder.run(index, product.id));
        }
        if (!productColumns.some((column) => column.name === "variants")) {
          connection.exec("ALTER TABLE products ADD COLUMN variants TEXT NOT NULL DEFAULT '[]'");
        }
        connection.exec("COMMIT");
      } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
      }
      const cartColumns = connection.prepare("PRAGMA table_info(cart_items)").all();
      if (!cartColumns.some((column) => column.name === "variant")) {
        connection.exec("BEGIN IMMEDIATE");
        try {
          connection.exec(`
            CREATE TABLE cart_items_with_variants (
              user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              product_id TEXT NOT NULL REFERENCES products(id),
              variant TEXT NOT NULL DEFAULT '',
              quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
              updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
              PRIMARY KEY (user_id, product_id, variant)
            );
            INSERT INTO cart_items_with_variants (user_id, product_id, variant, quantity, updated_at)
              SELECT user_id, product_id, '', quantity, updated_at FROM cart_items;
            DROP TABLE cart_items;
            ALTER TABLE cart_items_with_variants RENAME TO cart_items;
          `);
          connection.exec("COMMIT");
        } catch (error) {
          connection.exec("ROLLBACK");
          throw error;
        }
      }
      connection.exec("CREATE INDEX IF NOT EXISTS cart_items_user_idx ON cart_items(user_id)");
      connection.exec("CREATE INDEX IF NOT EXISTS products_sort_order_idx ON products(sort_order, created_at, id)");
      if (!isLocalDevelopment()) {
        await query(
          `UPDATE users
           SET role = CASE WHEN lower(email) = $1 THEN 'admin' ELSE 'customer' END`,
          [adminEmail],
        );
      }
      for (const product of initialProducts) {
        await query(
          `INSERT INTO products (id, name, description, category, category_name, price, unit, badge, visual, background, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
             (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM products))
           ON CONFLICT (id) DO NOTHING`,
          [product.id, product.name, product.description, product.category, product.categoryName,
            product.price, product.unit, product.badge, product.visual, product.background],
        );
      }
      if (isLocalDevelopment()) {
        await query(
          `INSERT INTO users (id, email, password_hash, role, email_verified)
           VALUES ($1, $2, $3, 'admin', TRUE)
           ON CONFLICT (email) DO UPDATE SET
             password_hash = EXCLUDED.password_hash,
             role = 'admin',
             email_verified = TRUE`,
          [randomUUID(), localAdminEmail, await passwordHash(process.env.LOCAL_ADMIN_PASSWORD)],
        );
      }
    })().catch((error) => {
      connection?.close();
      connection = undefined;
      schemaPromise = undefined;
      throw error;
    });
  }
  await schemaPromise;
  return {
    query,
    async connect() {
      const owner = {};
      return {
        query: (sql, values = []) => query(sql, values, owner),
        release() {
          if (activeTransaction === owner) {
            try {
              connection.exec("ROLLBACK");
            } finally {
              activeTransaction = undefined;
              const release = releaseTransactionLock;
              releaseTransactionLock = undefined;
              release();
            }
          }
        },
      };
    },
  };
}

export function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

export function fail(res, status, message) {
  send(res, status, { error: message });
}

export async function body(req, maxBytes = 16_384) {
  if (req.body !== undefined) {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
    if (Buffer.byteLength(typeof raw === "string" ? raw : JSON.stringify(raw)) > maxBytes) {
      throw Object.assign(new Error("Слишком большой запрос"), { status: 413 });
    }
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        return parsed;
      } catch {
        throw Object.assign(new Error("Некорректный JSON"), { status: 400 });
      }
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
    throw Object.assign(new Error("Некорректный JSON"), { status: 400 });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Слишком большой запрос"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw Object.assign(new Error("Некорректный JSON"), { status: 400 });
  }
}

export function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) throw Object.assign(new Error("Источник запроса не подтверждён"), { status: 403 });
  try {
    const parsedOrigin = new URL(origin);
    const requestHost = req.headers["x-forwarded-host"] || req.headers.host;
    const allowedOrigins = (process.env.CORS_ORIGINS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => new URL(value).origin);
    if (allowedOrigins.length
      ? !allowedOrigins.includes(parsedOrigin.origin)
      : parsedOrigin.host !== requestHost) throw new Error();
  } catch {
    throw Object.assign(new Error("Недопустимый источник запроса"), { status: 403 });
  }
}

function jwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error("JWT_SECRET must be at least 32 bytes");
  return secret;
}

function sign(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const content = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${content}`;
  const signature = createHmac("sha256", jwtSecret()).update(input).digest("base64url");
  return `${input}.${signature}`;
}

export function setSession(res, user) {
  const token = sign({
    sub: user.id,
    role: user.role,
    email: user.email,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
  });
  res.setHeader("Set-Cookie", `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`);
}

export function clearSession(res) {
  res.setHeader("Set-Cookie", "session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
}

export function getUser(req) {
  const token = (req.headers.cookie || "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith("session="))?.slice(8);
  if (!token) return null;
  try {
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) return null;
    const parsedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (parsedHeader.alg !== "HS256") return null;
    const expected = createHmac("sha256", jwtSecret()).update(`${header}.${payload}`).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!claims.sub || !claims.exp || claims.exp <= Date.now() / 1000) return null;
    return { id: claims.sub, email: claims.email, role: claims.role };
  } catch {
    return null;
  }
}

export function requireUser(req, res, role) {
  const user = getUser(req);
  if (!user) {
    fail(res, 401, "Войдите в аккаунт");
    return null;
  }
  if (role && user.role !== role) {
    fail(res, 403, "Недостаточно прав");
    return null;
  }
  return user;
}

export async function passwordHash(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

export async function verifyPassword(password, encoded) {
  const [saltHex, hashHex] = encoded.split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function authCodeHash(email, purpose, code) {
  return createHmac("sha256", jwtSecret()).update(`${email}:${purpose}:${code}`).digest("hex");
}

export function verifyAuthCodeHash(email, purpose, code, encoded) {
  const expected = Buffer.from(encoded, "hex");
  const actual = Buffer.from(authCodeHash(email, purpose, code), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function sendAuthCodeEmail(email, code, purpose) {
  if (process.env.NODE_ENV === "development" &&
    isLocalDevelopment()) {
    console.info(`[local email] ${purpose} code for ${email}: ${code}`);
    return true;
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    throw Object.assign(new Error("Отправка почты не настроена. Обратитесь к администратору."), { status: 503 });
  }
  const isVerification = purpose === "verify-email";
  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: isVerification ? "Подтверждение почты — Символ Спорта" : "Восстановление пароля — Символ Спорта",
        text: `${isVerification ? "Код подтверждения почты" : "Код для восстановления пароля"}: ${code}. Код действует 10 минут.`,
        html: `<p>${isVerification ? "Код подтверждения почты" : "Код для восстановления пароля"}:</p><p style="font-size:28px;font-weight:bold;letter-spacing:8px">${code}</p><p>Код действует 10 минут. Если вы не запрашивали это письмо, просто проигнорируйте его.</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw Object.assign(new Error("Не удалось отправить письмо. Попробуйте ещё раз позже."), { status: 502 });
  }
  if (!response.ok) {
    console.error("Resend rejected an authentication email:", response.status);
    throw Object.assign(new Error("Почтовый сервис не принял письмо. Проверьте отправителя и настройки Resend."), { status: 502 });
  }
  return false;
}

export async function sendContactEmail({ name, phone, message }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  const recipient = process.env.CONTACT_EMAIL;
  if (!apiKey || !from || !recipient) {
    throw Object.assign(new Error("Почта для заявок не настроена. Обратитесь к администратору."), { status: 503 });
  }
  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [recipient],
        subject: "Новая заявка с сайта «Символ Спорта»",
        text: [
          "Новая заявка с сайта «Символ Спорта».",
          `Имя: ${name}`,
          `Телефон: ${phone}`,
          `Сообщение: ${message || "не указано"}`,
        ].join("\n"),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw Object.assign(new Error("Не удалось отправить заявку. Попробуйте ещё раз позже."), { status: 502 });
  }
  if (!response.ok) {
    console.error("Resend rejected a contact request:", response.status);
    throw Object.assign(new Error("Почтовый сервис не принял заявку. Проверьте отправителя и настройки Resend."), { status: 502 });
  }
}

export async function enforceRateLimit(database, key) {
  const bucket = createHmac("sha256", jwtSecret()).update(key).digest("hex");
  const result = await database.query(
    `INSERT INTO auth_rate_limits (bucket, attempts, reset_at)
     VALUES ($1, 1, datetime('now', '+15 minutes'))
     ON CONFLICT (bucket) DO UPDATE SET
      attempts = CASE WHEN auth_rate_limits.reset_at <= CURRENT_TIMESTAMP THEN 1 ELSE auth_rate_limits.attempts + 1 END,
      reset_at = CASE WHEN auth_rate_limits.reset_at <= CURRENT_TIMESTAMP THEN datetime('now', '+15 minutes') ELSE auth_rate_limits.reset_at END
     RETURNING attempts`,
    [bucket],
  );
  if (result.rows[0].attempts > 10) throw Object.assign(new Error("Слишком много попыток. Попробуйте через 15 минут."), { status: 429 });
}

function encryptionKey() {
  const value = process.env.PAYMENT_ENCRYPTION_KEY || "";
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error("PAYMENT_ENCRYPTION_KEY must be 32 bytes (base64 or hex)");
  return key;
}

export function encryptSecret(secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${encrypted.toString("base64")}`;
}

export function decryptSecret(value) {
  const [iv, tag, content] = value.split(".");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(content, "base64")), decipher.final()]).toString("utf8");
}

export async function getPaymentCredentials(database) {
  const result = await database.query("SELECT shop_id, encrypted_secret FROM payment_settings WHERE id = 1");
  if (!result.rowCount) throw Object.assign(new Error("Сначала настройте ЮKassa в панели администратора"), { status: 503 });
  return { shopId: result.rows[0].shop_id, secret: decryptSecret(result.rows[0].encrypted_secret) };
}

function validConfirmationUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" ||
      !["yookassa.ru", "yoomoney.ru"].includes(url.hostname) ||
      !url.pathname.startsWith("/checkout/")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function refreshPayment(database, paymentId) {
  const order = await database.query(
    "SELECT id, user_id, items, total FROM orders WHERE provider_payment_id = $1",
    [paymentId],
  );
  if (!order.rowCount) throw Object.assign(new Error("Заказ платежа не найден"), { status: 404 });
  const credentials = await getPaymentCredentials(database);
  const response = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${credentials.shopId}:${credentials.secret}`).toString("base64")}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Object.assign(new Error("Не удалось проверить платёж в ЮKassa"), { status: 502 });
  const payment = await response.json();
  const orderId = order.rows[0].id;
  if (payment.metadata?.orderId !== orderId) {
    throw Object.assign(new Error("Платёж не соответствует заказу"), { status: 400 });
  }
  const amount = Number(payment.amount?.value);
  if (payment.currency !== "RUB" || Math.round(amount * 100) !== order.rows[0].total * 100) {
    throw Object.assign(new Error("Сумма или валюта платежа не совпадает с заказом"), { status: 400 });
  }
  const status = payment.status === "succeeded" && payment.paid === true
    ? "paid"
    : payment.status === "canceled" ? "canceled" : "pending";
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    if (status === "canceled") {
      await client.query("SELECT id FROM users WHERE id = $1", [order.rows[0].user_id]);
    }
    const updated = await client.query(
      "UPDATE orders SET status = $1 WHERE id = $2 AND status = 'pending' RETURNING user_id, items",
      [status, orderId],
    );
    if (status === "canceled" && updated.rowCount) {
      const items = Array.isArray(updated.rows[0].items) ? updated.rows[0].items : JSON.parse(updated.rows[0].items);
      for (const item of items) {
        await client.query(
          `INSERT INTO cart_items (user_id, product_id, variant, quantity)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (user_id, product_id, variant) DO UPDATE SET
             quantity = min(99, cart_items.quantity + EXCLUDED.quantity), updated_at = CURRENT_TIMESTAMP`,
          [updated.rows[0].user_id, item.productId, item.variant || "", item.quantity],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return { orderId, status, confirmationUrl: validConfirmationUrl(payment.confirmation?.confirmation_url) };
}

export { validConfirmationUrl };
