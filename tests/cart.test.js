import assert from "node:assert/strict";
import test from "node:test";
import { mergeCartQuantities } from "../src/utils/cart.js";
import {
  getCartKey,
  getProductPrice,
  getProductVariantName,
  parseCartKey,
} from "../src/utils/product.js";

test("merges cached cart snapshots without doubling quantities", () => {
  assert.deepEqual(
    mergeCartQuantities(
      { medal: 2, cup: 1 },
      { medal: 2, trophy: 3 },
    ),
    { medal: 2, cup: 1, trophy: 3 },
  );
});

test("keeps product sizes separate and uses the selected size price", () => {
  const product = {
    id: "award",
    price: 500,
    variants: [
      { name: "10 см", price: 800 },
      { name: "15 см", price: 1200 },
    ],
  };
  const key = getCartKey(product.id, "15 см");

  assert.equal(key, JSON.stringify(["award", "15 см"]));
  assert.deepEqual(parseCartKey(key), { productId: "award", variantName: "15 см" });
  assert.equal(getProductVariantName(product), "10 см");
  assert.equal(getProductPrice(product, "15 см"), 1200);
  assert.equal(getProductPrice({ ...product, variants: [] }), 500);
});
