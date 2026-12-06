import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  adminEmail,
  body,
  authCodeHash,
  checkOrigin,
  clearSession,
  db,
  encryptSecret,
  enforceRateLimit,
  fail,
  getPaymentCredentials,
  getUser,
  isLocalDevelopment,
  localAdminEmail,
  passwordHash,
  refreshPayment,
  requireUser,
  sendAuthCodeEmail,
  sendContactEmail,
  send,
  setSession,
  validConfirmationUrl,
  verifyAuthCodeHash,
  verifyPassword,
} from "../server/_lib.js";

function emailValue(value) {
  return typeof value === "string" && value.length <= 254
    ? value.trim().toLowerCase()
    : "";
}

function authCodeValue(value) {
  return typeof value === "string" && /^\d{4}$/.test(value) ? value : "";
}

async function issueAuthCode(database, email, purpose) {
  await database.query(
    "UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE email = $1 AND purpose = $2 AND used_at IS NULL",
    [email, purpose],
  );
  const code = String(randomInt(0, 10_000)).padStart(4, "0");
  const id = randomUUID();
  await database.query(
    `INSERT INTO auth_codes (id, email, purpose, code_hash, expires_at)
     VALUES ($1,$2,$3,$4,datetime('now', '+10 minutes'))`,
    [id, email, purpose, authCodeHash(email, purpose, code)],
  );
  try {
    return await sendAuthCodeEmail(email, code, purpose);
  } catch (error) {
    await database.query("UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
    throw error;
  }
}

async function consumeAuthCode(database, email, purpose, code) {
  const result = await database.query(
    `UPDATE auth_codes SET attempts = attempts + 1
     WHERE id = (
       SELECT id FROM auth_codes
       WHERE email = $1 AND purpose = $2 AND used_at IS NULL
         AND expires_at > CURRENT_TIMESTAMP AND attempts < 5
       ORDER BY created_at DESC LIMIT 1
     )
       AND attempts < 5
     RETURNING id, code_hash`,
    [email, purpose],
  );
  if (!result.rowCount || !verifyAuthCodeHash(email, purpose, code, result.rows[0].code_hash)) {
    throw Object.assign(new Error("Неверный или просроченный код"), { status: 400 });
  }
  return result.rows[0].id;
}

function productShape(row, useImageEndpoints = false) {
  const storedImages = row.image_urls ? JSON.parse(row.image_urls) : [];
  const storedImageUrls = storedImages.length ? storedImages : row.image_url ? [row.image_url] : [];
  const imageUrls = useImageEndpoints
    ? storedImageUrls.map((imageUrl, index) => {
      if (typeof imageUrl !== "string" || !imageUrl.startsWith("data:image/")) return imageUrl;
      const version = createHash("sha256").update(imageUrl).digest("hex");
      return `/api/product-images/${encodeURIComponent(row.id)}/${index}?v=${version}`;
    })
    : storedImageUrls;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    categoryName: row.category_name,
    price: row.price,
    variants: row.variants ? JSON.parse(row.variants) : [],
    unit: row.unit,
    badge: row.badge,
    visual: row.visual,
    background: row.background,
    imageUrl: imageUrls[0] || null,
    imageUrls,
  };
}

async function getAdmin(req, res, database) {
  const user = requireUser(req, res, "admin");
  if (!user) return null;
  const allowedLocalEmail = isLocalDevelopment() ? localAdminEmail : "";
  await database.query(
    "SELECT id FROM users WHERE id = $1 AND role = 'admin' AND (lower(email) = $2 OR lower(email) = $3)",
    [user.id, adminEmail, allowedLocalEmail],
  )
    .then((result) => {
      if (!result.rowCount) throw Object.assign(new Error("Недостаточно прав"), { status: 403 });
    });
  return user;
}

function validProductImage(imageUrl) {
  if (imageUrl === null) return true;
  if (typeof imageUrl !== "string") return false;
  const imageMatch = imageUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  return Boolean(imageMatch && Buffer.from(imageMatch[2], "base64").length <= 1_000_000);
}

function validProductImages(imageUrls) {
  return Array.isArray(imageUrls) && imageUrls.length <= 10 &&
    imageUrls.every((imageUrl) => typeof imageUrl === "string" && validProductImage(imageUrl));
}

function validProductVariants(variants) {
  if (!Array.isArray(variants) || variants.length > 20) return false;
  const names = new Set();
  return variants.every((variant) => {
    if (!variant || typeof variant.name !== "string" || !variant.name.trim() ||
      variant.name.trim().length > 40 || !Number.isSafeInteger(variant.price) ||
      variant.price < 0 || variant.price > 100_000_000) return false;
    const name = variant.name.trim().toLocaleLowerCase("ru-RU");
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = req.method || "GET";
  if (method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (path !== "payments/webhook" && method !== "GET") checkOrigin(req);

  if (path === "health" && method === "GET") {
    const checks = {
    database: process.env.SQLITE_PATH !== ":memory:",
    sqliteEncryption: /^[0-9a-f]{64}$/i.test(process.env.SQLITE_ENCRYPTION_KEY || ""),
      authentication: Boolean(process.env.JWT_SECRET && Buffer.byteLength(process.env.JWT_SECRET) >= 32),
      email: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
      localAuthCodes: process.env.NODE_ENV === "development" && process.env.LOCAL_DEV_ADMIN === "true",
      contactEmail: Boolean(process.env.CONTACT_EMAIL),
      paymentEncryption: Boolean(process.env.PAYMENT_ENCRYPTION_KEY),
    };
    if (!checks.database) {
      return send(res, 503, { ok: false, error: "Database URL is not configured", checks });
    }
    try {
      await (await db()).query("SELECT 1");
    } catch (error) {
      console.error("Health check database connection failed:", error);
      return send(res, 503, { ok: false, error: "Database connection failed", checks: { ...checks, database: false } });
    }
    return send(res, 200, { ok: true, checks });
  }

  const database = await db();

  const productImageMatch = path.match(/^product-images\/([a-z0-9-]+)\/(\d+)$/);
  if (productImageMatch && method === "GET") {
    const imageIndex = Number(productImageMatch[2]);
    if (!Number.isSafeInteger(imageIndex) || imageIndex > 9) return fail(res, 404, "Фото не найдено");
    const result = await database.query(
      "SELECT image_url, image_urls FROM products WHERE id = $1",
      [productImageMatch[1]],
    );
    if (!result.rowCount) return fail(res, 404, "Фото не найдено");
    const storedImages = result.rows[0].image_urls ? JSON.parse(result.rows[0].image_urls) : [];
    const imageUrls = storedImages.length ? storedImages : result.rows[0].image_url ? [result.rows[0].image_url] : [];
    const imageMatch = imageUrls[imageIndex]?.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!imageMatch) return fail(res, 404, "Фото не найдено");
    const image = Buffer.from(imageMatch[2], "base64");
    if (image.length > 1_000_000) return fail(res, 404, "Фото не найдено");
    res.statusCode = 200;
    res.setHeader("Content-Type", `image/${imageMatch[1]}`);
    res.setHeader("Content-Length", image.length);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(image);
    return;
  }

  if (path === "contact" && method === "POST") {
    const data = await body(req);
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const phone = typeof data.phone === "string" ? data.phone.trim() : "";
    const message = typeof data.message === "string" ? data.message.trim() : "";
    if (!name || name.length > 120 || !/^[+()\d\s-]{7,25}$/.test(phone) || message.length > 1500) {
      return fail(res, 400, "Проверьте имя, телефон и длину сообщения");
    }
    const forwardedFor = req.headers["x-forwarded-for"];
    const clientIp = typeof forwardedFor === "string"
      ? forwardedFor.split(",")[0].trim()
      : req.socket?.remoteAddress || "unknown";
    await enforceRateLimit(database, `contact:${clientIp}`);
    await sendContactEmail({ name, phone, message });
    return send(res, 200, { ok: true });
  }

  if (path === "products" && method === "GET") {
    const result = await database.query("SELECT * FROM products ORDER BY sort_order, created_at, id");
    return send(res, 200, { products: result.rows.map((product) => productShape(product, true)) });
  }

  if (path === "auth/register" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    const password = typeof data.password === "string" ? data.password : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "Введите корректную почту");
    if (password.length < 10 || password.length > 128) return fail(res, 400, "Пароль должен содержать от 10 до 128 символов");
    await enforceRateLimit(database, `register:${email}`);
    const role = email === adminEmail ? "admin" : "customer";
    const result = await database.query(
      `INSERT INTO users (id, email, password_hash, role, email_verified) VALUES ($1,$2,$3,$4,FALSE)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, role`,
      [randomUUID(), email, await passwordHash(password), role],
    );
    if (!result.rowCount) {
      const existing = await database.query("SELECT email_verified FROM users WHERE email = $1", [email]);
      if (!existing.rowCount || existing.rows[0].email_verified) {
        return fail(res, 409, "Аккаунт с этой почтой уже существует");
      }
    }
    const codeLoggedLocally = await issueAuthCode(database, email, "verify-email");
    return send(res, result.rowCount ? 201 : 200, { verificationRequired: true, codeLoggedLocally });
  }

  if (path === "auth/login" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    const password = typeof data.password === "string" ? data.password : "";
    await enforceRateLimit(database, `login:${email}`);
    const result = await database.query(
      "SELECT id, email, password_hash, role, email_verified FROM users WHERE email = $1",
      [email],
    );
    const encoded = result.rows[0]?.password_hash || `${"00".repeat(16)}:${"00".repeat(64)}`;
    const valid = password.length <= 128 && await verifyPassword(password, encoded);
    if (!result.rowCount || !valid) return fail(res, 401, "Неверная почта или пароль");
    if (!result.rows[0].email_verified) return fail(res, 403, "Подтвердите почту кодом из письма");
    setSession(res, result.rows[0]);
    return send(res, 200, { user: { id: result.rows[0].id, email, role: result.rows[0].role } });
  }

  if (path === "auth/verification/resend" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "Введите корректную почту");
    await enforceRateLimit(database, `verification-resend:${email}`);
    const user = await database.query("SELECT id FROM users WHERE email = $1 AND email_verified = FALSE", [email]);
    const codeLoggedLocally = user.rowCount
      ? await issueAuthCode(database, email, "verify-email")
      : false;
    return send(res, 200, { ok: true, codeLoggedLocally });
  }

  if (path === "auth/verify-email" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    const code = authCodeValue(data.code);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !code) return fail(res, 400, "Введите почту и четырёхзначный код");
    await enforceRateLimit(database, `verify-email:${email}`);
    const codeId = await consumeAuthCode(database, email, "verify-email", code);
    const client = await database.connect();
    let user;
    try {
      await client.query("BEGIN");
      const consumed = await client.query(
        "UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1 AND used_at IS NULL RETURNING id",
        [codeId],
      );
      if (!consumed.rowCount) {
        await client.query("ROLLBACK");
        return fail(res, 400, "Неверный или просроченный код");
      }
      const verified = await client.query(
        "UPDATE users SET email_verified = TRUE WHERE email = $1 RETURNING id, email, role",
        [email],
      );
      if (!verified.rowCount) {
        await client.query("ROLLBACK");
        return fail(res, 400, "Аккаунт не найден");
      }
      await client.query(
        "UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE email = $1 AND purpose = 'verify-email' AND used_at IS NULL",
        [email],
      );
      await client.query("COMMIT");
      user = verified.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    setSession(res, user);
    return send(res, 200, { user });
  }

  if (path === "auth/password/forgot" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "Введите корректную почту");
    await enforceRateLimit(database, `password-forgot:${email}`);
    const user = await database.query("SELECT id FROM users WHERE email = $1", [email]);
    const codeLoggedLocally = user.rowCount
      ? await issueAuthCode(database, email, "reset-password")
      : false;
    return send(res, 200, { ok: true, codeLoggedLocally });
  }

  if (path === "auth/password/reset" && method === "POST") {
    const data = await body(req);
    const email = emailValue(data.email);
    const code = authCodeValue(data.code);
    const password = typeof data.password === "string" ? data.password : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !code) {
      return fail(res, 400, "Введите почту и четырёхзначный код");
    }
    if (password.length < 10 || password.length > 128) {
      return fail(res, 400, "Пароль должен содержать от 10 до 128 символов");
    }
    await enforceRateLimit(database, `password-reset:${email}`);
    const codeId = await consumeAuthCode(database, email, "reset-password", code);
    const hash = await passwordHash(password);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const consumed = await client.query(
        "UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1 AND used_at IS NULL RETURNING id",
        [codeId],
      );
      if (!consumed.rowCount) {
        await client.query("ROLLBACK");
        return fail(res, 400, "Неверный или просроченный код");
      }
      const updated = await client.query(
        "UPDATE users SET password_hash = $1, email_verified = TRUE WHERE email = $2 RETURNING id",
        [hash, email],
      );
      if (!updated.rowCount) {
        await client.query("ROLLBACK");
        return fail(res, 400, "Аккаунт не найден");
      }
      await client.query(
        "UPDATE auth_codes SET used_at = CURRENT_TIMESTAMP WHERE email = $1 AND purpose = 'reset-password' AND used_at IS NULL",
        [email],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(res, 200, { ok: true });
  }

  if (path === "auth/me" && method === "GET") {
    const tokenUser = getUser(req);
    if (!tokenUser) return send(res, 200, { user: null });
    const result = await database.query("SELECT id, email, role FROM users WHERE id = $1", [tokenUser.id]);
    if (!result.rowCount) return send(res, 200, { user: null });
    return send(res, 200, { user: result.rows[0] });
  }

  if (path === "auth/logout" && method === "POST") {
    clearSession(res);
    return send(res, 200, { ok: true });
  }

  if (path === "favorites" && method === "GET") {
    const user = requireUser(req, res);
    if (!user) return;
    const result = await database.query(
      "SELECT product_id FROM user_favorites WHERE user_id = $1 ORDER BY created_at DESC, product_id",
      [user.id],
    );
    return send(res, 200, { productIds: result.rows.map((row) => row.product_id) });
  }

  if (path === "favorites" && method === "PUT") {
    const user = requireUser(req, res);
    if (!user) return;
    const data = await body(req);
    if (!Array.isArray(data.productIds) || data.productIds.length > 500 ||
      !data.productIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 100)) {
      return fail(res, 400, "Некорректный список избранного");
    }
    const productIds = [...new Set(data.productIds)];
    const foundProducts = productIds.length
      ? await database.query(
        `SELECT id FROM products WHERE id IN (${productIds.map((_, index) => `$${index + 1}`).join(",")})`,
        productIds,
      )
      : { rows: [], rowCount: 0 };
    if (foundProducts.rowCount !== productIds.length) {
      return fail(res, 400, "В избранном есть неизвестный товар");
    }
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM user_favorites WHERE user_id = $1", [user.id]);
      for (const productId of productIds) {
        await client.query(
          "INSERT INTO user_favorites (user_id, product_id) VALUES ($1, $2)",
          [user.id, productId],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(res, 200, { ok: true });
  }

  if (path === "cart" && method === "GET") {
    const user = requireUser(req, res);
    if (!user) return;
    const result = await database.query(
      "SELECT c.product_id, c.variant, c.quantity, p.variants FROM cart_items c JOIN products p ON p.id = c.product_id WHERE c.user_id = $1 ORDER BY c.product_id, c.variant",
      [user.id],
    );
    const items = {};
    for (const row of result.rows) {
      const variants = row.variants ? JSON.parse(row.variants) : [];
      const variantName = variants.some((variant) => variant.name === row.variant)
        ? row.variant
        : variants[0]?.name || "";
      const cartKey = variantName ? JSON.stringify([row.product_id, variantName]) : row.product_id;
      items[cartKey] = row.quantity;
    }
    return send(res, 200, { items });
  }

  if (path === "cart" && method === "PUT") {
    const user = requireUser(req, res);
    if (!user) return;
    const data = await body(req);
    if (!Array.isArray(data.items) || data.items.length > 100) return fail(res, 400, "Некорректная корзина");
    const lines = new Map();
    for (const item of data.items) {
      if (!item || typeof item.productId !== "string" || !Number.isInteger(item.quantity) ||
        item.quantity < 1 || item.quantity > 99 ||
        (item.variant !== undefined && (typeof item.variant !== "string" || item.variant.length > 40))) {
        return fail(res, 400, "Некорректный товар в корзине");
      }
      const key = JSON.stringify([item.productId, item.variant || ""]);
      lines.set(key, { productId: item.productId, variant: item.variant || "", quantity: item.quantity });
    }
    const productIds = [...new Set([...lines.values()].map((item) => item.productId))];
    const foundProducts = productIds.length
      ? await database.query(
        `SELECT id, variants FROM products WHERE id IN (${productIds.map((_, index) => `$${index + 1}`).join(",")})`,
        productIds,
      )
      : { rows: [], rowCount: 0 };
    if (foundProducts.rowCount !== productIds.length) return fail(res, 400, "В корзине есть неизвестный товар");
    const productsById = new Map(foundProducts.rows.map((product) => [
      product.id,
      product.variants ? JSON.parse(product.variants) : [],
    ]));
    for (const item of lines.values()) {
      const variants = productsById.get(item.productId);
      if (item.variant && !variants.some((variant) => variant.name === item.variant)) {
        return fail(res, 400, "Выбранный вариант товара больше недоступен");
      }
      if (!item.variant && variants.length) item.variant = variants[0].name;
    }
    const normalizedLines = new Map();
    for (const item of lines.values()) {
      const key = JSON.stringify([item.productId, item.variant]);
      const quantity = (normalizedLines.get(key)?.quantity || 0) + item.quantity;
      if (quantity > 99) return fail(res, 400, "Количество одного варианта не может превышать 99");
      normalizedLines.set(key, { ...item, quantity });
    }
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM users WHERE id = $1", [user.id]);
      await client.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
      for (const item of normalizedLines.values()) {
        await client.query(
          `INSERT INTO cart_items (user_id, product_id, variant, quantity)
           SELECT $1, id, $3, $4 FROM products WHERE id = $2`,
          [user.id, item.productId, item.variant, item.quantity],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(res, 200, { ok: true });
  }

  if (path === "admin/products" && method === "GET") {
    if (!await getAdmin(req, res, database)) return;
    const result = await database.query("SELECT * FROM products ORDER BY sort_order, created_at, id");
    return send(res, 200, { products: result.rows.map(productShape) });
  }

  if (path === "admin/products/order" && method === "PUT") {
    if (!await getAdmin(req, res, database)) return;
    const data = await body(req, 1_000_000);
    if (!Array.isArray(data.productIds) ||
      data.productIds.some((id) => typeof id !== "string") ||
      new Set(data.productIds).size !== data.productIds.length) {
      return fail(res, 400, "Некорректный порядок товаров");
    }

    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const currentProducts = await client.query("SELECT id FROM products");
      const currentIds = new Set(currentProducts.rows.map((product) => product.id));
      if (data.productIds.length !== currentIds.size ||
        data.productIds.some((id) => !currentIds.has(id))) {
        await client.query("ROLLBACK");
        return fail(res, 409, "Список товаров изменился. Обновите каталог и попробуйте снова.");
      }
      for (const [index, productId] of data.productIds.entries()) {
        await client.query("UPDATE products SET sort_order = $1 WHERE id = $2", [index, productId]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(res, 200, { productIds: data.productIds });
  }

  if (path === "admin/products" && method === "POST") {
    if (!await getAdmin(req, res, database)) return;
    const data = await body(req, 14_000_000);
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const description = typeof data.description === "string" ? data.description.trim() : "";
    const category = typeof data.category === "string" ? data.category : "awards";
    const categoryName = typeof data.categoryName === "string" ? data.categoryName.trim() : "";
    const price = data.price;
    const unit = typeof data.unit === "string" ? data.unit.trim() : "за шт.";
    const variants = data.variants === undefined ? [] : data.variants;
    const imageUrls = data.imageUrls === undefined
      ? data.imageUrl == null ? [] : [data.imageUrl]
      : data.imageUrls;
    if (!validProductImages(imageUrls)) {
      return fail(res, 400, "Загрузите изображение JPEG, PNG или WebP размером до 1 МБ после сжатия");
    }
    if (!validProductVariants(variants)) {
      return fail(res, 400, "Проверьте названия и цены вариантов товара");
    }
    if (!name || name.length > 120 || description.length > 500 ||
      !["cups", "awards", "medals", "plaques", "figures", "bases", "print"].includes(category) || !categoryName ||
      categoryName.length > 80 || !Number.isSafeInteger(price) || price < 0 || price > 100000000 ||
      !unit || unit.length > 40) return fail(res, 400, "Проверьте название, категорию и цену товара");
    const id = `custom-${randomUUID()}`;
    const result = await database.query(
      `INSERT INTO products (id, name, description, category, category_name, price, unit, badge, visual, image_url, image_urls, variants, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'Новинка','cup',$8,$9,$10,
         (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM products))
       RETURNING *`,
      [id, name, description, category, categoryName, price, unit, imageUrls[0] || null,
        JSON.stringify(imageUrls), JSON.stringify(variants.map((variant) => ({
          name: variant.name.trim(),
          price: variant.price,
        })))],
    );
    return send(res, 201, { product: productShape(result.rows[0]) });
  }

  const priceMatch = path.match(/^admin\/products\/([a-z0-9-]+)$/);
  if (priceMatch && method === "DELETE") {
    if (!await getAdmin(req, res, database)) return;
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const existing =       await client.query("SELECT id FROM products WHERE id = $1", [priceMatch[1]]);
      if (!existing.rowCount) {
        await client.query("ROLLBACK");
        return fail(res, 404, "Товар не найден");
      }
      await client.query("DELETE FROM cart_items WHERE product_id = $1", [priceMatch[1]]);
      await client.query("DELETE FROM products WHERE id = $1", [priceMatch[1]]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return send(res, 200, { ok: true });
  }
  if (priceMatch && method === "PATCH") {
    if (!await getAdmin(req, res, database)) return;
    const data = await body(req, 14_000_000);
    const updates = [];
    const values = [];
    const allowedCategories = ["cups", "awards", "medals", "plaques", "figures", "bases", "print"];
    if (Object.hasOwn(data, "price")) {
      if (!Number.isSafeInteger(data.price) || data.price < 0 || data.price > 100000000) {
        return fail(res, 400, "Укажите корректную цену в рублях");
      }
      values.push(data.price);
      updates.push(`price = $${values.length}`);
    }
    for (const [field, column, maxLength] of [
      ["name", "name", 120],
      ["description", "description", 500],
      ["categoryName", "category_name", 80],
      ["unit", "unit", 40],
      ["badge", "badge", 40],
    ]) {
      if (!Object.hasOwn(data, field)) continue;
      const value = typeof data[field] === "string" ? data[field].trim() : "";
      if (!value || value.length > maxLength) {
        return fail(res, 400, `Проверьте значение поля «${field}»`);
      }
      values.push(value);
      updates.push(`${column} = $${values.length}`);
    }
    if (Object.hasOwn(data, "category")) {
      if (!allowedCategories.includes(data.category)) {
        return fail(res, 400, "Выберите корректную категорию товара");
      }
      values.push(data.category);
      updates.push(`category = $${values.length}`);
    }
    if (Object.hasOwn(data, "variants")) {
      if (!validProductVariants(data.variants)) {
        return fail(res, 400, "Проверьте названия и цены вариантов товара");
      }
      values.push(JSON.stringify(data.variants.map((variant) => ({
        name: variant.name.trim(),
        price: variant.price,
      }))));
      updates.push(`variants = $${values.length}`);
    }
    if (Object.hasOwn(data, "imageUrls")) {
      if (!validProductImages(data.imageUrls)) {
        return fail(res, 400, "Укажите до 10 изображений JPEG, PNG или WebP размером до 1 МБ каждое");
      }
      values.push(data.imageUrls[0] || null);
      updates.push(`image_url = $${values.length}`);
      values.push(JSON.stringify(data.imageUrls));
      updates.push(`image_urls = $${values.length}`);
    } else if (Object.hasOwn(data, "imageUrl")) {
      if (!validProductImage(data.imageUrl)) {
        return fail(res, 400, "Загрузите изображение JPEG, PNG или WebP размером до 1 МБ после сжатия");
      }
      values.push(data.imageUrl);
      updates.push(`image_url = $${values.length}`);
      values.push(JSON.stringify(data.imageUrl ? [data.imageUrl] : []));
      updates.push(`image_urls = $${values.length}`);
    }
    if (!updates.length) return fail(res, 400, "Не указаны поля для обновления");
    values.push(priceMatch[1]);
    const result = await database.query(
      `UPDATE products SET ${updates.join(", ")} WHERE id = $${values.length} RETURNING *`,
      values,
    );
    if (!result.rowCount) return fail(res, 404, "Товар не найден");
    return send(res, 200, { product: productShape(result.rows[0]) });
  }

  if (path === "admin/carts" && method === "GET") {
    if (!await getAdmin(req, res, database)) return;
    const result = await database.query(`
      SELECT u.id AS user_id, u.email, u.created_at AS user_created_at,
             c.product_id, c.variant, c.quantity, c.updated_at AS cart_updated_at,
             p.name, p.price, p.variants
      FROM users u
      LEFT JOIN cart_items c ON c.user_id = u.id
      LEFT JOIN products p ON p.id = c.product_id
      WHERE u.role = 'customer'
      ORDER BY u.created_at DESC, u.email, p.name
    `);
    const carts = new Map();
    for (const row of result.rows) {
      if (!carts.has(row.user_id)) carts.set(row.user_id, {
        userId: row.user_id, email: row.email, createdAt: row.user_created_at, items: [],
      });
      if (row.product_id) {
        const variants = row.variants ? JSON.parse(row.variants) : [];
        const selectedVariant = variants.find((variant) => variant.name === row.variant) || variants[0];
        carts.get(row.user_id).items.push({
          productId: row.product_id,
          name: row.name,
          variant: selectedVariant?.name || "",
          price: selectedVariant?.price ?? row.price,
          quantity: row.quantity,
          updatedAt: row.cart_updated_at,
        });
      }
    }
    return send(res, 200, { carts: [...carts.values()] });
  }

  if (path === "admin/orders" && method === "GET") {
    if (!await getAdmin(req, res, database)) return;
    const result = await database.query(
      "SELECT id, email, customer_name, phone, items, total, status, created_at FROM orders ORDER BY created_at DESC LIMIT 200",
    );
    const orders = result.rows.map((order) => ({
      ...order,
      items: Array.isArray(order.items) ? order.items : JSON.parse(order.items),
    }));
    return send(res, 200, { orders });
  }

  if (path === "admin/payment-settings" && method === "GET") {
    if (!await getAdmin(req, res, database)) return;
    const result = await database.query("SELECT shop_id FROM payment_settings WHERE id = 1");
    return send(res, 200, { configured: Boolean(result.rowCount), shopId: result.rows[0]?.shop_id || "" });
  }

  if (path === "admin/payment-settings" && method === "PUT") {
    if (!await getAdmin(req, res, database)) return;
    const data = await body(req);
    const shopId = typeof data.shopId === "string" ? data.shopId.trim() : "";
    const secret = typeof data.secretKey === "string" ? data.secretKey.trim() : "";
    if (!/^\d{1,20}$/.test(shopId) || shopId.length > 20 || (secret && secret.length > 256)) {
      return fail(res, 400, "Проверьте идентификатор магазина и секретный ключ");
    }
    const existing = await database.query("SELECT encrypted_secret FROM payment_settings WHERE id = 1");
    if (!secret && !existing.rowCount) return fail(res, 400, "Для первой настройки введите секретный ключ");
    const encryptedSecret = secret ? encryptSecret(secret) : existing.rows[0].encrypted_secret;
    await database.query(
      `INSERT INTO payment_settings (id, shop_id, encrypted_secret) VALUES (1,$1,$2)
       ON CONFLICT (id) DO UPDATE SET shop_id = EXCLUDED.shop_id,
         encrypted_secret = EXCLUDED.encrypted_secret, updated_at = CURRENT_TIMESTAMP`,
      [shopId, encryptedSecret],
    );
    return send(res, 200, { configured: true, shopId });
  }

  if (path === "payments/create" && method === "POST") {
    const user = requireUser(req, res);
    if (!user) return;
    const data = await body(req);
    const idempotencyKey = req.headers["idempotency-key"];
    const customerName = typeof data.name === "string" ? data.name.trim() : "";
    const phone = typeof data.phone === "string" ? data.phone.trim() : "";
    if (typeof idempotencyKey !== "string" || !/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
      return fail(res, 400, "Не удалось подтвердить повторный запрос. Обновите страницу и попробуйте снова.");
    }
    if (!Number.isSafeInteger(data.expectedTotal) || data.expectedTotal < 0) {
      return fail(res, 400, "Не удалось проверить сумму корзины. Обновите страницу и повторите попытку.");
    }
    if (!customerName || customerName.length > 120 || !/^[+()\d\s-]{7,25}$/.test(phone)) {
      return fail(res, 400, "Введите имя и корректный номер телефона");
    }
    const credentials = await getPaymentCredentials(database);
    const client = await database.connect();
    let order;
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM users WHERE id = $1", [user.id]);
      const previous = await client.query(
        `SELECT id, customer_name, phone, items, total, status, provider_payment_id, idempotency_key
         FROM orders WHERE user_id = $1 AND idempotency_key = $2`,
        [user.id, idempotencyKey],
      );
      if (previous.rowCount) {
        order = previous.rows[0];
      } else {
        const pending = await client.query(
          `SELECT id, customer_name, phone, items, total, status, provider_payment_id, idempotency_key
           FROM orders WHERE user_id = $1 AND status = 'pending'
           ORDER BY created_at DESC LIMIT 1`,
          [user.id],
        );
        if (pending.rowCount) {
          order = pending.rows[0];
          await client.query("UPDATE orders SET idempotency_key = $1 WHERE id = $2", [idempotencyKey, order.id]);
        } else {
          const cart = await client.query(
            `SELECT c.product_id, c.variant, c.quantity, p.name, p.price, p.unit, p.variants
             FROM cart_items c JOIN products p ON p.id = c.product_id
             WHERE c.user_id = $1 ORDER BY p.id`,
            [user.id],
          );
          if (!cart.rowCount) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Корзина пуста");
          }
          const items = [];
          for (const item of cart.rows) {
            const variants = item.variants ? JSON.parse(item.variants) : [];
            const variant = variants.find((option) => option.name === item.variant) || variants[0];
            if (variants.length && !variant) {
              await client.query("ROLLBACK");
              return fail(res, 409, "Вариант товара больше недоступен. Обновите корзину.");
            }
            if (item.variant && variants.length && !variants.some((option) => option.name === item.variant)) {
              await client.query("ROLLBACK");
              return fail(res, 409, "Вариант товара больше недоступен. Обновите корзину.");
            }
            items.push({
              productId: item.product_id,
              name: item.name,
              variant: variant?.name || "",
              price: variant?.price ?? item.price,
              unit: item.unit,
              quantity: item.quantity,
            });
          }
          const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
          if (!Number.isSafeInteger(total) || total < 1 || total > 2_000_000_000) {
            await client.query("ROLLBACK");
            return fail(res, 400, "Сумма заказа превышает допустимый предел");
          }
          if (data.expectedTotal !== total) {
            await client.query("ROLLBACK");
            return send(res, 409, {
              error: "Цены каталога изменились. Проверьте обновлённую сумму и повторите оформление.",
              total,
            });
          }
          order = {
            id: randomUUID(),
            customer_name: customerName,
            phone,
            items,
            total,
            status: "pending",
            provider_payment_id: null,
          };
          await client.query(
            `INSERT INTO orders
             (id, user_id, email, customer_name, phone, items, total, status, idempotency_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8)`,
            [order.id, user.id, user.email, customerName, phone, JSON.stringify(items), total, idempotencyKey],
          );
          await client.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (order.status === "paid") return send(res, 200, { orderId: order.id, paid: true });
    if (order.status !== "pending") return fail(res, 409, "Этот заказ уже закрыт. Повторите оформление.");
    if (order.provider_payment_id) {
      const existingPayment = await refreshPayment(database, order.provider_payment_id);
      if (existingPayment.status === "paid") return send(res, 200, { orderId: order.id, paid: true });
      if (existingPayment.status !== "pending") return fail(res, 409, "Платёж отменён. Создайте новый заказ.");
      if (existingPayment.confirmationUrl) {
        return send(res, 200, { orderId: order.id, confirmationUrl: existingPayment.confirmationUrl });
      }
    }
    const origin = req.headers.origin || `https://${req.headers["x-forwarded-host"] || req.headers.host}`;
    const returnUrl = new URL("/", origin);
    returnUrl.searchParams.set("payment_id", order.id);
    const orderItems = Array.isArray(order.items) ? order.items : JSON.parse(order.items);
    let response;
    try {
      response = await fetch("https://api.yookassa.ru/v3/payments", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${credentials.shopId}:${credentials.secret}`).toString("base64")}`,
          "Content-Type": "application/json",
          "Idempotence-Key": order.id,
        },
        body: JSON.stringify({
          amount: { value: order.total.toFixed(2), currency: "RUB" },
          capture: true,
          confirmation: { type: "redirect", return_url: returnUrl.toString() },
          description: `Заказ ${order.id}`,
          metadata: { orderId: order.id },
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw Object.assign(new Error("Результат запроса в ЮKassa неизвестен. Повторите попытку, не меняя заказ."), { status: 503 });
    }
    const payment = await response.json().catch(() => ({}));
    if (response.status >= 500) {
      throw Object.assign(new Error("ЮKassa временно недоступна. Повторите попытку, не меняя заказ."), { status: 503 });
    }
    const confirmationUrl = validConfirmationUrl(payment.confirmation?.confirmation_url);
    if (!response.ok || !payment.id || !confirmationUrl) {
      if (response.ok) {
        throw Object.assign(new Error("ЮKassa вернула некорректный ответ. Повторите попытку, не меняя заказ."), { status: 503 });
      }
      const restore = await database.connect();
      try {
        await restore.query("BEGIN");
        await restore.query("SELECT id FROM users WHERE id = $1", [user.id]);
        const failed = await restore.query(
          "UPDATE orders SET status = 'failed' WHERE id = $1 AND status = 'pending' RETURNING id",
          [order.id],
        );
        if (failed.rowCount) {
          for (const item of orderItems) {
            await restore.query(
              `INSERT INTO cart_items (user_id, product_id, variant, quantity)
               VALUES ($1,$2,$3,$4)
               ON CONFLICT (user_id, product_id, variant) DO UPDATE SET
                 quantity = min(99, cart_items.quantity + EXCLUDED.quantity), updated_at = CURRENT_TIMESTAMP`,
              [user.id, item.productId, item.variant || "", item.quantity],
            );
          }
        }
        await restore.query("COMMIT");
      } catch (error) {
        await restore.query("ROLLBACK");
        throw error;
      } finally {
        restore.release();
      }
      return fail(res, 502, "ЮKassa отклонила создание платежа. Проверьте ключи и настройки магазина.");
    }
    if (payment.metadata?.orderId !== order.id || payment.currency !== "RUB" ||
      Math.round(Number(payment.amount?.value) * 100) !== order.total * 100) {
      throw Object.assign(new Error("Параметры платежа ЮKassa не совпали с заказом. Повторите попытку, не меняя заказ."), { status: 503 });
    }
    await database.query("UPDATE orders SET provider_payment_id = $1 WHERE id = $2", [payment.id, order.id]);
    return send(res, 201, { orderId: order.id, confirmationUrl });
  }

  if (path === "payments/status" && method === "GET") {
    const user = requireUser(req, res);
    if (!user) return;
    const orderId = url.searchParams.get("id");
    if (!orderId || !/^[0-9a-f-]{36}$/i.test(orderId)) return fail(res, 400, "Некорректный номер заказа");
    const result = await database.query(
      "SELECT id, status, provider_payment_id FROM orders WHERE id = $1 AND user_id = $2",
      [orderId, user.id],
    );
    if (!result.rowCount) return fail(res, 404, "Заказ не найден");
    let status = result.rows[0].status;
    if (status === "pending" && result.rows[0].provider_payment_id) {
      status = (await refreshPayment(database, result.rows[0].provider_payment_id)).status;
    }
    return send(res, 200, { orderId, status });
  }

  if (path === "payments/webhook" && method === "POST") {
    const data = await body(req);
    const paymentId = data.object?.id;
    if (typeof paymentId !== "string" || !/^[0-9a-f-]{36}$/i.test(paymentId) ||
      !["payment.succeeded", "payment.canceled"].includes(data.event)) {
      return fail(res, 400, "Некорректное событие ЮKassa");
    }
    await refreshPayment(database, paymentId);
    return send(res, 200, { ok: true });
  }

  return fail(res, 404, "Маршрут не найден");
}

export default async function handler(req, res) {
  try {
    await handle(req, res);
  } catch (error) {
    if (res.writableEnded) return;
    if (error.status) return fail(res, error.status, error.message);
    console.error("API request failed:", error);
    return fail(res, 500, "Внутренняя ошибка сервера");
  }
}
