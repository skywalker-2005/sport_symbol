export function getProductVariants(product) {
  return Array.isArray(product?.variants) ? product.variants : [];
}

export function getProductVariantName(product, variantName = "") {
  const variants = getProductVariants(product);
  if (!variants.length) return "";
  return variants.some((variant) => variant.name === variantName)
    ? variantName
    : variants[0].name;
}

export function getProductPrice(product, variantName = "") {
  const variants = getProductVariants(product);
  const selectedName = getProductVariantName(product, variantName);
  const selectedVariant = variants.find((variant) => variant.name === selectedName);
  return selectedVariant ? selectedVariant.price : product.price;
}

export function getCartKey(productId, variantName = "") {
  return variantName ? JSON.stringify([productId, variantName]) : productId;
}

export function parseCartKey(key) {
  if (!key.startsWith("[")) return { productId: key, variantName: "" };
  try {
    const parsed = JSON.parse(key);
    if (Array.isArray(parsed) && parsed.length === 2 &&
      typeof parsed[0] === "string" && typeof parsed[1] === "string" && parsed[1]) {
      return { productId: parsed[0], variantName: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}
