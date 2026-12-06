import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

test("SQLite API enforces the administrator email and preserves customer access", () => {
  const directory = mkdtempSync(join(tmpdir(), "simvol-sqlite-test-"));
  const databasePath = join(directory, "app.sqlite");
  const apiPath = fileURLToPath(new URL("../api/[...path].js", import.meta.url));
  const libPath = fileURLToPath(new URL("../server/_lib.js", import.meta.url));
  const script = `
    import { randomUUID } from "node:crypto";
    import { readFileSync } from "node:fs";
    import Database from "better-sqlite3-multiple-ciphers";
    const legacyDatabase = new Database(process.env.SQLITE_PATH);
    legacyDatabase.pragma("cipher='sqlcipher'");
    legacyDatabase.pragma("key = \\"x'" + process.env.SQLITE_ENCRYPTION_KEY + "'\\"");
    legacyDatabase.exec(\`
      CREATE TABLE products (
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
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    \`);
    legacyDatabase.exec(\`
      INSERT INTO products
        (id, name, description, category, category_name, price, unit, badge, visual, background, created_at)
      VALUES
        ('legacy-later', 'Legacy later', '', 'awards', 'Награды', 100, 'шт.', '', 'cup', '#fff', '2024-02-01'),
        ('legacy-earlier', 'Legacy earlier', '', 'awards', 'Награды', 100, 'шт.', '', 'cup', '#fff', '2024-01-01')
    \`);
    legacyDatabase.exec(\`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'customer',
        email_verified INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO users (id, email, password_hash) VALUES ('legacy-customer', 'legacy@example.com', 'legacy-hash');
      CREATE TABLE cart_items (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, product_id)
      );
      INSERT INTO cart_items (user_id, product_id, quantity) VALUES ('legacy-customer', 'legacy-earlier', 3);
    \`);
    legacyDatabase.close();
    const { db: getDatabase, passwordHash } = await import(${JSON.stringify(pathToFileURL(libPath).href)});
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
      const contentType = response.headers["Content-Type"] || "";
      return {
        status: response.statusCode,
        body: contentType.startsWith("image/")
          ? response.data
          : JSON.parse(response.data || "null"),
        contentType,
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
    if (products.body.products[0].id !== "legacy-earlier" || products.body.products[1].id !== "legacy-later") {
      throw new Error("Legacy product order was not preserved during migration");
    }
    if (login.status !== 401) throw new Error("Login accepted an injected email");
    if (admin.status !== 200 || !admin.cookie) throw new Error("Local admin login failed");

    const emailAdmin = await request("/api/auth/register", "POST", {
      email: "simvol-sporta@yandex.ru",
      password: "target-admin-password",
    });
    if (emailAdmin.status !== 201) throw new Error("Email admin registration incorrectly required a setup token");
    const database = await getDatabase();
    const migratedCart = await database.query(
      "SELECT product_id, variant, quantity FROM cart_items WHERE user_id = $1",
      ["legacy-customer"],
    );
    if (migratedCart.rowCount !== 1 || migratedCart.rows[0].product_id !== "legacy-earlier" ||
      migratedCart.rows[0].variant !== "" || migratedCart.rows[0].quantity !== 3) {
      throw new Error("Existing cart was not preserved during size-variant migration");
    }
    await database.query(
      "INSERT INTO orders (id, user_id, email, customer_name, phone, items, total, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')",
      ["legacy-order", "legacy-customer", "legacy@example.com", "Тест", "+79990000000",
        JSON.stringify([{ productId: "legacy-earlier", name: "Награда", variant: "10 см", price: 4250, quantity: 1 }]), 4250],
    );
    await database.query("UPDATE users SET email_verified = TRUE WHERE email = $1", ["simvol-sporta@yandex.ru"]);
    await database.query(
      "INSERT INTO users (id, email, password_hash, role, email_verified) VALUES ($1,$2,$3,'admin',TRUE)",
      [randomUUID(), "other-admin@example.com", await passwordHash("other-admin-password")],
    );
    const emailAdminLogin = await request("/api/auth/login", "POST", {
      email: "simvol-sporta@yandex.ru",
      password: "target-admin-password",
    });
    const otherAdminLogin = await request("/api/auth/login", "POST", {
      email: "other-admin@example.com",
      password: "other-admin-password",
    });
    if (emailAdminLogin.status !== 200 || emailAdminLogin.body.user.role !== "admin") {
      throw new Error("Configured email was not granted admin role");
    }
    if (otherAdminLogin.status !== 200 || otherAdminLogin.body.user.role !== "admin") {
      throw new Error("Could not prepare an unrelated admin-role account");
    }
    const adminProducts = await request("/api/admin/products", "GET", undefined, emailAdminLogin.cookie.split(";", 1)[0]);
    const otherAdminProducts = await request("/api/admin/products", "GET", undefined, otherAdminLogin.cookie.split(";", 1)[0]);
    if (adminProducts.status !== 200) throw new Error("Configured email could not access the admin API");
    if (otherAdminProducts.status !== 403) throw new Error("An unrelated admin-role account accessed the admin API");
    const imageData = "data:image/jpeg;base64," + Buffer.alloc(20_000, 1).toString("base64");
    const imageUpdate = await request(
      "/api/admin/products/" + products.body.products[0].id,
      "PATCH",
      {
        name: "Новая награда",
        description: "Обновлённое описание",
        category: "awards",
        categoryName: "Специальные награды",
        price: 4250,
        unit: "за комплект",
        badge: "Эксклюзив",
        variants: [
          { name: "10 см", price: 4250 },
          { name: "15 см", price: 6200 },
        ],
        imageUrls: [imageData, imageData],
        imageUrl: "data:image/jpeg;base64," + Buffer.alloc(20_000, 2).toString("base64"),
      },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    if (imageUpdate.status !== 200 || imageUpdate.body.product.imageUrls.length !== 2 ||
      imageUpdate.body.product.imageUrl !== imageData || imageUpdate.body.product.name !== "Новая награда" ||
      imageUpdate.body.product.description !== "Обновлённое описание" || imageUpdate.body.product.category !== "awards" ||
      imageUpdate.body.product.categoryName !== "Специальные награды" || imageUpdate.body.product.price !== 4250 ||
      imageUpdate.body.product.unit !== "за комплект" || imageUpdate.body.product.badge !== "Эксклюзив" ||
      imageUpdate.body.product.variants.length !== 2 || imageUpdate.body.product.variants[1].price !== 6200) {
      throw new Error("Admin product editor did not persist all editable fields");
    }
    const adminCarts = await request(
      "/api/admin/carts",
      "GET",
      undefined,
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    const legacyCustomerCart = adminCarts.body.carts.find(({ userId }) => userId === "legacy-customer");
    if (!legacyCustomerCart?.items.some((item) => item.variant === "10 см" && item.price === 4250)) {
      throw new Error("Admin cart view did not resolve the selected variant price");
    }
    const adminOrders = await request(
      "/api/admin/orders",
      "GET",
      undefined,
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    const savedOrder = adminOrders.body.orders.find(({ id }) => id === "legacy-order");
    if (!Array.isArray(savedOrder?.items) || savedOrder.items[0].variant !== "10 см") {
      throw new Error("Admin orders did not return selected product variant details");
    }
    const updatedCatalog = await request("/api/products");
    const galleryProduct = updatedCatalog.body.products.find(({ id }) => id === products.body.products[0].id);
    if (!galleryProduct || galleryProduct.imageUrls.length !== 2 ||
      galleryProduct.imageUrl !== galleryProduct.imageUrls[0] ||
      galleryProduct.imageUrls.some((imageUrl) => imageUrl.startsWith("data:")) ||
      galleryProduct.variants.length !== 2 || galleryProduct.variants[0].price !== 4250) {
      throw new Error("Public catalog did not return lightweight image URLs");
    }
    const catalogImage = await request(galleryProduct.imageUrls[1]);
    if (catalogImage.status !== 200 || catalogImage.contentType !== "image/jpeg" ||
      !Buffer.isBuffer(catalogImage.body) || !catalogImage.body.equals(Buffer.alloc(20_000, 1))) {
      throw new Error("Public image endpoint did not return the saved product image");
    }
    const tooManyImages = await request(
      "/api/admin/products/" + products.body.products[0].id,
      "PATCH",
      { imageUrls: Array(11).fill(imageData) },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    if (tooManyImages.status !== 400) throw new Error("Admin product gallery accepted more than 10 images");
    const duplicateVariants = await request(
      "/api/admin/products/" + products.body.products[0].id,
      "PATCH",
      { variants: [{ name: "Одинаковый", price: 100 }, { name: "одинаковый", price: 200 }] },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    if (duplicateVariants.status !== 400) throw new Error("Admin product editor accepted duplicate variant names");

    const cookie = admin.cookie.split(";", 1)[0];
    const cartWrite = await request("/api/cart", "PUT", {
      items: [
        { productId: products.body.products[0].id, variant: "10 см", quantity: 2 },
        { productId: products.body.products[0].id, variant: "15 см", quantity: 1 },
      ],
    }, cookie);
    const invalidVariantCart = await request("/api/cart", "PUT", {
      items: [{ productId: products.body.products[0].id, variant: "несуществующий", quantity: 1 }],
    }, cookie);
    const favoriteWrite = await request("/api/favorites", "PUT", {
      productIds: [products.body.products[0].id],
    }, cookie);
    const cartRead = await request("/api/cart", "GET", undefined, cookie);
    const favoriteRead = await request("/api/favorites", "GET", undefined, cookie);
    const otherFavoriteRead = await request(
      "/api/favorites",
      "GET",
      undefined,
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    if (cartWrite.status !== 200 ||
      cartRead.body.items[JSON.stringify([products.body.products[0].id, "10 см"])] !== 2 ||
      cartRead.body.items[JSON.stringify([products.body.products[0].id, "15 см"])] !== 1 ||
      invalidVariantCart.status !== 400) {
      throw new Error("SQLite cart did not preserve separate variant choices");
    }
    if (favoriteWrite.status !== 200 || favoriteRead.body.productIds[0] !== products.body.products[0].id ||
      otherFavoriteRead.body.productIds.length !== 0) {
      throw new Error("SQLite API did not persist favorites per user");
    }
    const addedProduct = await request(
      "/api/admin/products",
      "POST",
      {
        name: "Новый товар",
        description: "Проверка добавления в конец",
        category: "awards",
        categoryName: "Награды",
        price: 250,
        unit: "за шт.",
        imageUrls: [],
      },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    const catalogWithAddedProduct = await request("/api/products");
    if (addedProduct.status !== 201 ||
      catalogWithAddedProduct.body.products.at(-1)?.id !== addedProduct.body.product.id) {
      throw new Error("New product was not appended after the existing catalog order");
    }
    const currentCatalog = await request("/api/products");
    const reorderedIds = currentCatalog.body.products.map(({ id }) => id).reverse();
    const orderSave = await request(
      "/api/admin/products/order",
      "PUT",
      { productIds: reorderedIds },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    const reorderedCatalog = await request("/api/products");
    const reorderedAdminCatalog = await request(
      "/api/admin/products",
      "GET",
      undefined,
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    const incompleteOrder = await request(
      "/api/admin/products/order",
      "PUT",
      { productIds: reorderedIds.slice(1) },
      emailAdminLogin.cookie.split(";", 1)[0],
    );
    if (orderSave.status !== 200 ||
      reorderedCatalog.body.products.map(({ id }) => id).join(",") !== reorderedIds.join(",") ||
      reorderedAdminCatalog.body.products.map(({ id }) => id).join(",") !== reorderedIds.join(",") ||
      incompleteOrder.status !== 409) {
      throw new Error("Admin product ordering did not persist or validate the complete list");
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
        ADMIN_EMAIL: "simvol-sporta@yandex.ru",
        ADMIN_SETUP_TOKEN: "",
        SQLITE_PATH: databasePath,
        SQLITE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        JWT_SECRET: "0123456789abcdef0123456789abcdef",
        PAYMENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    });

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const migrationScript = `
      const { db } = await import(${JSON.stringify(pathToFileURL(libPath).href)});
      const database = await db();
      const result = await database.query("SELECT email, role FROM users");
      const roles = Object.fromEntries(result.rows.map(({ email, role }) => [email, role]));
      if (roles["simvol-sporta@yandex.ru"] !== "admin") throw new Error("Configured administrator role was not retained");
      if (roles["other-admin@example.com"] !== "customer") throw new Error("Legacy administrator role was not removed");
      if (roles["admin@localhost.test"] !== "customer") throw new Error("Non-production administrator role was not removed");
    `;
    const migrated = spawnSync(process.execPath, ["--input-type=module", "-e", migrationScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        LOCAL_DEV_ADMIN: "",
        SQLITE_PATH: databasePath,
        SQLITE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        JWT_SECRET: "0123456789abcdef0123456789abcdef",
        PAYMENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    });
    assert.equal(migrated.status, 0, `${migrated.stdout}\n${migrated.stderr}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
