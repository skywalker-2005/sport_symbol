import { useEffect, useState } from "react";
import { categories } from "../data/products.js";
import { API_BASE_URL, apiRequest } from "../utils/api.js";
import { formatPrice } from "../utils.js";
import { getProductPrice } from "../utils/product.js";
import UiIcon from "./UiIcon.jsx";

const tabs = [
  ["products", "Товары и цены"],
  ["carts", "Корзины"],
  ["orders", "Заказы"],
  ["payments", "ЮKassa"],
];

function dataUrlByteLength(dataUrl) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor(base64.length * 3 / 4) - padding;
}

async function compressProductImage(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Выберите изображение JPEG, PNG или WebP");
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error("Исходное изображение должно быть не больше 10 МБ");
  }

  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Не удалось обработать изображение");

    for (let maxDimension = 1200; maxDimension >= 350; maxDimension = Math.floor(maxDimension * 0.8)) {
      const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      for (const quality of [0.82, 0.68, 0.54, 0.4]) {
        const compressedImage = canvas.toDataURL("image/jpeg", quality);
        if (dataUrlByteLength(compressedImage) <= 1_000_000) return compressedImage;
      }
    }

    throw new Error("Не удалось сжать изображение до 1 МБ. Выберите другое фото.");
  } finally {
    bitmap.close();
  }
}

export default function AdminPanel({ isOpen, onClose, onProductsChange }) {
  const [tab, setTab] = useState("products");
  const [products, setProducts] = useState([]);
  const [productSearch, setProductSearch] = useState("");
  const [carts, setCarts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [paymentSettings, setPaymentSettings] = useState({ configured: false, shopId: "" });
  const [status, setStatus] = useState("");
  const [alertMessage, setAlertMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [imageUrls, setImageUrls] = useState([]);
  const [imageInputKey, setImageInputKey] = useState(0);
  const [editingProductId, setEditingProductId] = useState(null);
  const [editingVariants, setEditingVariants] = useState([]);
  const [newVariants, setNewVariants] = useState([]);
  const [draggedProductId, setDraggedProductId] = useState(null);
  const [dropTargetId, setDropTargetId] = useState(null);
  const normalizedProductSearch = productSearch.trim().toLocaleLowerCase("ru");
  const filteredProducts = products.filter((product) => (
    !normalizedProductSearch ||
    [product.name, product.description, product.categoryName, product.category]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase("ru")
      .includes(normalizedProductSearch)
  ));

  function showError(message) {
    setStatus("");
    setAlertMessage(message);
  }

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const load = async () => {
      setStatus("");
      try {
        if (tab === "products") {
          const result = await apiRequest("admin/products");
          if (active) setProducts(result.products);
        } else if (tab === "carts") {
          const result = await apiRequest("admin/carts");
          if (active) setCarts(result.carts);
        } else if (tab === "orders") {
          const result = await apiRequest("admin/orders");
          if (active) setOrders(result.orders);
        } else {
          const result = await apiRequest("admin/payment-settings");
          if (active) setPaymentSettings(result);
        }
      } catch (error) {
        if (active) showError(error.message);
      }
    };
    load();
    return () => { active = false; };
  }, [isOpen, tab]);

  if (!isOpen) return null;

  async function updateProduct(product, event) {
    event.preventDefault();
    setBusy(true);
    setStatus("");
    const form = new FormData(event.currentTarget);
    try {
      const { product: updatedProduct } = await apiRequest(`admin/products/${product.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: form.get("name"),
          description: form.get("description"),
          category: form.get("category"),
          categoryName: form.get("categoryName"),
          price: Number(form.get("price")),
          unit: form.get("unit"),
          badge: form.get("badge"),
          variants: editingVariants.map((variant) => ({
            name: variant.name.trim(),
            price: Number(variant.price),
          })),
        }),
      });
      setProducts((current) => current.map((item) => item.id === product.id ? updatedProduct : item));
      setEditingProductId(null);
      onProductsChange();
      setStatus("Товар обновлён");
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteProduct(product) {
    if (!window.confirm(`Удалить товар «${product.name}»?`)) return;
    setBusy(true);
    setStatus("");
    try {
      await apiRequest(`admin/products/${product.id}`, { method: "DELETE" });
      setProducts((current) => current.filter((item) => item.id !== product.id));
      onProductsChange();
      setStatus("Товар удален");
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function persistProductOrder(nextProducts) {
    const previousProducts = products;
    setProducts(nextProducts);
    setBusy(true);
    setStatus("");
    try {
      await apiRequest("admin/products/order", {
        method: "PUT",
        body: JSON.stringify({ productIds: nextProducts.map((product) => product.id) }),
      });
      setStatus("Порядок товаров сохранён");
      onProductsChange();
    } catch (error) {
      setProducts(previousProducts);
      showError(error.message);
    } finally {
      setBusy(false);
      setDraggedProductId(null);
      setDropTargetId(null);
    }
  }

  function moveProduct(sourceId, targetId) {
    if (busy || normalizedProductSearch || sourceId === targetId) return;
    const sourceIndex = products.findIndex((product) => product.id === sourceId);
    const targetIndex = products.findIndex((product) => product.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const nextProducts = [...products];
    const [movedProduct] = nextProducts.splice(sourceIndex, 1);
    nextProducts.splice(targetIndex, 0, movedProduct);
    void persistProductOrder(nextProducts);
  }

  async function addProduct(event) {
    event.preventDefault();
    setBusy(true);
    setStatus("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const category = categories.find((item) => item.id === form.get("category"));
    try {
      const { product } = await apiRequest("admin/products", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          description: form.get("description"),
          category: category.id,
          categoryName: category.label,
          price: Number(form.get("price")),
          unit: form.get("unit"),
          variants: newVariants.map((variant) => ({
            name: variant.name.trim(),
            price: Number(variant.price),
          })),
          imageUrls,
          imageUrl: imageUrls[0] || null,
        }),
      });
      const supportsGallery = Array.isArray(product.imageUrls);
      const savedProduct = {
        ...product,
        imageUrls: supportsGallery ? product.imageUrls : product.imageUrl ? [product.imageUrl] : [],
      };
      setProducts((current) => [...current, savedProduct]);
      formElement.reset();
      setImageUrls([]);
      setImageInputKey((current) => current + 1);
      setNewVariants([]);
      onProductsChange();
      if (imageUrls.length > 1 && (!supportsGallery || product.imageUrls.length !== imageUrls.length)) {
        showError("Сервер сохранил не все фото. Обновите API сайта, чтобы включить галерею товаров.");
      } else {
        setStatus("Товар добавлен");
      }
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
  }

  function updateVariant(setVariants, variants, index, field, value) {
    setVariants(variants.map((variant, variantIndex) => (
      variantIndex === index ? { ...variant, [field]: value } : variant
    )));
  }

  function renderVariantFields(variants, setVariants, prefix) {
    return (
      <div className="admin-variants">
        <div className="admin-variants__header">
          <div>
            <b>Размеры и цены</b>
            <small>Если вариантов нет, используется обычная цена товара.</small>
          </div>
          <button
            className="button button--light"
            type="button"
            disabled={busy || variants.length >= 20}
            onClick={() => setVariants([...variants, { name: "", price: "" }])}
          >Добавить размер</button>
        </div>
        {variants.map((variant, index) => (
          <div className="admin-variant-row" key={`${prefix}-${index}`}>
            <label>
              Размер / вариант
              <input
                type="text"
                maxLength="40"
                value={variant.name}
                required
                onChange={(event) => updateVariant(setVariants, variants, index, "name", event.target.value)}
              />
            </label>
            <label>
              Цена, ₽
              <input
                type="number"
                min="0"
                max="100000000"
                step="1"
                value={variant.price}
                required
                onChange={(event) => updateVariant(setVariants, variants, index, "price", event.target.value)}
              />
            </label>
            <button
              className="admin-variant-row__remove"
              type="button"
              disabled={busy}
              onClick={() => setVariants(variants.filter((_, variantIndex) => variantIndex !== index))}
              aria-label={`Удалить вариант ${variant.name || index + 1}`}
            >Удалить</button>
          </div>
        ))}
      </div>
    );
  }

  async function persistProductImages(product, nextImageUrls) {
    const { product: updatedProduct } = await apiRequest(`admin/products/${product.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        imageUrls: nextImageUrls,
        imageUrl: nextImageUrls[0] || null,
      }),
    });
    const supportsGallery = Array.isArray(updatedProduct.imageUrls);
    const savedProduct = {
      ...updatedProduct,
      imageUrls: supportsGallery ? updatedProduct.imageUrls : updatedProduct.imageUrl ? [updatedProduct.imageUrl] : [],
    };
    if (supportsGallery && savedProduct.imageUrls.length !== nextImageUrls.length) {
      throw new Error("Сервер сохранил не все фото товара");
    }
    setProducts((current) => current.map((item) => item.id === product.id ? savedProduct : item));
    onProductsChange();
    if (!supportsGallery && nextImageUrls.length > 1) {
      throw new Error("Сервер сохранил только одно фото. Обновите API сайта, чтобы включить галерею товаров.");
    }
  }

  async function selectProductImage(event, product = null) {
    const input = event.currentTarget;
    const files = Array.from(input.files || []);
    if (!files.length) return;

    setBusy(true);
    setStatus("");
    try {
      const currentImages = product ? (product.imageUrls?.length ? product.imageUrls : product.imageUrl ? [product.imageUrl] : []) : imageUrls;
      if (currentImages.length + files.length > 10) {
        throw new Error("На один товар можно добавить не более 10 фото");
      }
      const compressedImages = [];
      for (const file of files) compressedImages.push(await compressProductImage(file));
      if (product) {
        await persistProductImages(product, [...currentImages, ...compressedImages]);
        setStatus("Фото товара добавлены");
      } else {
        setImageUrls((current) => [...current, ...compressedImages]);
      }
    } catch (error) {
      showError(error.message || "Не удалось загрузить изображение");
    } finally {
      setBusy(false);
      input.value = "";
    }
  }

  async function removeProductImage(product, imageIndex) {
    setBusy(true);
    setStatus("");
    try {
      const currentImages = product.imageUrls?.length ? product.imageUrls : product.imageUrl ? [product.imageUrl] : [];
      await persistProductImages(product, currentImages.filter((_, index) => index !== imageIndex));
      setStatus("Фото товара удалено");
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function savePaymentSettings(event) {
    event.preventDefault();
    setBusy(true);
    setStatus("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await apiRequest("admin/payment-settings", {
        method: "PUT",
        body: JSON.stringify({ shopId: form.get("shopId"), secretKey: form.get("secretKey") }),
      });
      setPaymentSettings(result);
      formElement.reset();
      setStatus("Настройки ЮKassa сохранены");
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="checkout-overlay admin-overlay">
      <button className="cart-overlay__backdrop" type="button" onClick={onClose} aria-label="Закрыть панель" />
      <section className="admin-panel" role="dialog" aria-modal="true" aria-labelledby="admin-title">
        <header className="admin-panel__header">
          <div>
            <p className="eyebrow"><span /> УПРАВЛЕНИЕ МАГАЗИНОМ</p>
            <h2 id="admin-title">Панель администратора</h2>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть"><UiIcon name="close" /></button>
        </header>
        <nav className="admin-tabs" aria-label="Разделы панели">
          {tabs.map(([id, label]) => (
            <button type="button" key={id} className={tab === id ? "is-active" : ""} onClick={() => setTab(id)}>{label}</button>
          ))}
        </nav>
        <div className="admin-panel__content">
          {tab === "products" && (
            <>
              <h3>Каталог и цены</h3>
              <div className="admin-product-toolbar">
                <label className="admin-product-search">
                  <UiIcon name="search" />
                  <input
                    type="search"
                    value={productSearch}
                    onChange={(event) => setProductSearch(event.target.value)}
                    placeholder="Поиск наград"
                    aria-label="Поиск наград"
                  />
                </label>
                <small>{filteredProducts.length} из {products.length}</small>
                <small>{normalizedProductSearch ? "Сбросьте поиск, чтобы менять порядок" : "Перетаскивайте за три полоски"}</small>
              </div>
              <div className="admin-products">
                {filteredProducts.map((product, productIndex) => {
                  const productImages = product.imageUrls?.length
                    ? product.imageUrls
                    : product.imageUrl
                      ? [product.imageUrl]
                      : [];
                  return (
                  <article
                    className={`admin-product${editingProductId === product.id ? " is-editing" : ""}${draggedProductId === product.id ? " is-dragging" : ""}${dropTargetId === product.id ? " is-drop-target" : ""}`}
                    key={product.id}
                    onDragOver={(event) => {
                      if (busy || normalizedProductSearch || !draggedProductId || draggedProductId === product.id) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      setDropTargetId(product.id);
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const sourceId = event.dataTransfer.getData("text/plain") || draggedProductId;
                      if (sourceId) moveProduct(sourceId, product.id);
                    }}
                  >
                    <div className="admin-product__summary">
                      <span className="admin-product__info">
                        {product.imageUrl
                          ? <img className="admin-product__thumb" src={product.imageUrl} alt="" />
                          : <span className="admin-product__thumb admin-product__thumb--empty" aria-hidden="true" />}
                        <span>
                          <b>{product.name}</b>
                          <small>
                            {product.categoryName} · {formatPrice(getProductPrice(product))} · {product.unit}
                            {product.variants?.length > 1 ? ` · ${product.variants.length} вариантов` : ""}
                          </small>
                        </span>
                      </span>
                      <div className="admin-product__actions">
                        <button
                          className="admin-product__drag"
                          type="button"
                          draggable={!busy && !normalizedProductSearch}
                          disabled={busy || Boolean(normalizedProductSearch)}
                          aria-label={`Перетащить товар ${product.name}`}
                          title="Перетащите, чтобы изменить порядок"
                          onDragStart={(event) => {
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("text/plain", product.id);
                            setDraggedProductId(product.id);
                          }}
                          onDragEnd={() => {
                            setDraggedProductId(null);
                            setDropTargetId(null);
                          }}
                        ><span /><span /><span /></button>
                        <div className="admin-product__move-buttons">
                          <button
                            type="button"
                            disabled={busy || Boolean(normalizedProductSearch) || productIndex === 0}
                            aria-label={`Поднять товар ${product.name}`}
                            onClick={() => moveProduct(product.id, products[productIndex - 1]?.id)}
                          >↑</button>
                          <button
                            type="button"
                            disabled={busy || Boolean(normalizedProductSearch) || productIndex === products.length - 1}
                            aria-label={`Опустить товар ${product.name}`}
                            onClick={() => moveProduct(product.id, products[productIndex + 1]?.id)}
                          >↓</button>
                        </div>
                        <button
                          className="button button--red"
                          type="button"
                          disabled={busy}
                          aria-expanded={editingProductId === product.id}
                          onClick={() => {
                            const opening = editingProductId !== product.id;
                            setEditingProductId(opening ? product.id : null);
                            setEditingVariants(opening
                              ? (product.variants || []).map((variant) => ({
                                name: variant.name,
                                price: String(variant.price),
                              }))
                              : []);
                          }}
                        >{editingProductId === product.id ? "Закрыть" : "Редактировать"}</button>
                        <button className="button button--delete" type="button" disabled={busy} onClick={() => deleteProduct(product)}>Удалить</button>
                      </div>
                    </div>
                    <div className="admin-product__image-actions">
                      <div className="admin-product__gallery-header">
                        <b>Фото товара <small>{productImages.length}/10</small></b>
                        <label className="admin-photo-upload">
                          Добавить фото
                          <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={busy || productImages.length >= 10} aria-label={`Добавить фото товара ${product.name}`} onChange={(event) => selectProductImage(event, product)} />
                        </label>
                      </div>
                      {productImages.length ? (
                        <div className="admin-product__gallery">
                          {productImages.map((image, imageIndex) => (
                            <div className="admin-product__gallery-item" key={`${imageIndex}-${image.slice(-24)}`}>
                              <img src={image} alt={`${product.name} — фото ${imageIndex + 1}`} />
                              <button className="button button--delete" type="button" disabled={busy} onClick={() => removeProductImage(product, imageIndex)}>
                                Удалить фото {imageIndex + 1}
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="admin-product__gallery-empty">У товара пока нет фотографий.</p>
                      )}
                    </div>
                    {editingProductId === product.id && (
                      <form className="admin-product__editor" onSubmit={(event) => updateProduct(product, event)}>
                        <div className="admin-product__edit-fields">
                          <label>Название<input name="name" maxLength="120" defaultValue={product.name} required /></label>
                          <label>Категория
                            <select className="admin-category-select" name="category" defaultValue={product.category} required>
                              {categories.filter((item) => item.id !== "all").map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}
                            </select>
                          </label>
                          <label>Название категории в каталоге<input name="categoryName" maxLength="80" defaultValue={product.categoryName} required /></label>
                          <label>Цена, ₽<input name="price" type="number" min="0" max="100000000" step="1" defaultValue={product.price} required /></label>
                          <label>Единица измерения<input name="unit" maxLength="40" defaultValue={product.unit} required /></label>
                          <label>Метка карточки<input name="badge" maxLength="40" defaultValue={product.badge} required /></label>
                          <label className="admin-product__edit-wide">Описание<textarea name="description" rows="3" maxLength="500" defaultValue={product.description} required /></label>
                        </div>
                        {renderVariantFields(editingVariants, setEditingVariants, product.id)}
                        <div className="admin-product__editor-actions">
                          <button className="button button--red" type="submit" disabled={busy}>Сохранить изменения</button>
                          <button className="button button--light" type="button" disabled={busy} onClick={() => setEditingProductId(null)}>Отмена</button>
                        </div>
                      </form>
                    )}
                  </article>
                  );
                })}
                {!filteredProducts.length && (
                  <p className="admin-help" role="status">
                    {products.length ? "По вашему запросу ничего не найдено." : "В каталоге пока нет наград."}
                  </p>
                )}
              </div>
              <h3 className="admin-subheading">Добавить товар</h3>
              <form className="checkout-form admin-add-product" onSubmit={addProduct}>
                <div className="admin-add-product__fields">
                  <label>Название<input name="name" maxLength="120" required /></label>
                  <label className="admin-add-product__wide">Описание<input name="description" maxLength="500" required /></label>
                  <label>Категория<select className="admin-category-select" name="category">{categories.filter((item) => item.id !== "all").map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label>
                  <label>Цена, ₽<input name="price" type="number" min="0" max="100000000" step="1" required /></label>
                  <label>Единица<input name="unit" defaultValue="за шт." maxLength="40" required /></label>
                  <label className="admin-image-upload admin-add-product__wide">
                    Фото товара ({imageUrls.length}/10)
                    <input key={imageInputKey} name="image" type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={busy || imageUrls.length >= 10} onChange={selectProductImage} />
                  </label>
                  {imageUrls.length > 0 && (
                    <div className="admin-image-preview admin-add-product__wide">
                      {imageUrls.map((image, imageIndex) => (
                        <div className="admin-image-preview__item" key={imageIndex}>
                          <img src={image} alt={`Фото товара ${imageIndex + 1}`} />
                          <button type="button" className="text-link" onClick={() => setImageUrls((current) => current.filter((_, index) => index !== imageIndex))}>Убрать</button>
                        </div>
                      ))}
                      <button type="button" className="text-link" onClick={() => {
                        setImageUrls([]);
                        setImageInputKey((current) => current + 1);
                      }}>Убрать все фото</button>
                    </div>
                  )}
                </div>
                {renderVariantFields(newVariants, setNewVariants, "new-product")}
                <button className="button button--red" type="submit" disabled={busy}>Добавить товар</button>
              </form>
            </>
          )}
          {tab === "carts" && (
            <>
              <h3>Корзины покупателей <small>Включая неоплаченные</small></h3>
              <div className="admin-carts">
                {carts.length ? carts.map((cart) => (
                  <article className="admin-customer" key={cart.userId}>
                    <b>{cart.email}</b>
                    <small>Аккаунт создан: {new Date(cart.createdAt).toLocaleString("ru-RU")}</small>
                    {cart.items.length ? (
                      <ul>{cart.items.map((item) => <li key={`${item.productId}-${item.variant}`}>{item.name}{item.variant ? ` · ${item.variant}` : ""} — {item.quantity} шт. × {formatPrice(item.price)} <small>(изменено {new Date(item.updatedAt).toLocaleString("ru-RU")})</small></li>)}</ul>
                    ) : <p>Корзина пуста</p>}
                  </article>
                )) : <p>Покупателей пока нет.</p>}
              </div>
            </>
          )}
          {tab === "orders" && (
            <>
              <h3>Последние заказы</h3>
              <div className="admin-carts">
                {orders.length ? orders.map((order) => (
                  <article className="admin-customer" key={order.id}>
                    <b>{order.customer_name} · {formatPrice(order.total)} · {order.status}</b>
                    <small>{order.email} · {order.phone} · {new Date(order.created_at).toLocaleString("ru-RU")}</small>
                    <ul>{order.items.map((item, index) => <li key={`${item.productId}-${item.variant || index}`}>{item.name}{item.variant ? ` · ${item.variant}` : ""} — {item.quantity} шт.</li>)}</ul>
                  </article>
                )) : <p>Заказов пока нет.</p>}
              </div>
            </>
          )}
          {tab === "payments" && (
            <>
              <h3>Подключение ЮKassa</h3>
              <p className="admin-help">Секретный ключ шифруется на сервере и никогда не возвращается в браузер. Для сохранения ключей задайте PAYMENT_ENCRYPTION_KEY в переменных окружения backend-сервиса.</p>
              <form className="checkout-form admin-payment-form" onSubmit={savePaymentSettings}>
                <label>Идентификатор магазина<input name="shopId" inputMode="numeric" pattern="[0-9]{1,20}" value={paymentSettings.shopId} onChange={(event) => setPaymentSettings((current) => ({ ...current, shopId: event.target.value }))} required /></label>
                <label>Секретный ключ<input name="secretKey" type="password" autoComplete="new-password" maxLength="256" placeholder={paymentSettings.configured ? "Оставьте пустым, чтобы не менять" : "Вставьте секретный ключ ЮKassa"} required={!paymentSettings.configured} /></label>
                <button className="button button--red" type="submit" disabled={busy}>Сохранить настройки</button>
              </form>
              <p className={paymentSettings.configured ? "admin-payment-state is-ready" : "admin-payment-state"}>
                {paymentSettings.configured ? "Данные магазина сохранены" : "Платежи пока не настроены"}
              </p>
              <p className="admin-help">URL уведомлений в кабинете ЮKassa: <code>{API_BASE_URL || window.location.origin}/api/payments/webhook</code>. Включите события payment.succeeded и payment.canceled.</p>
            </>
          )}
          <p className={`form-status ${["Товар добавлен", "Товар обновлён", "Товар удален", "Фото товара добавлены", "Фото товара удалено", "Настройки ЮKassa сохранены"].includes(status) ? "form-status--success" : "form-status--error"}`} role="status">{status}</p>
        </div>
      </section>
      {alertMessage && (
        <div className="admin-alert-backdrop">
          <section className="admin-alert" role="alertdialog" aria-modal="true" aria-labelledby="admin-alert-title" aria-describedby="admin-alert-message">
            <h2 id="admin-alert-title">Не удалось выполнить действие</h2>
            <p id="admin-alert-message">{alertMessage}</p>
            <button className="button button--red" type="button" autoFocus onClick={() => setAlertMessage("")}>ОК</button>
          </section>
        </div>
      )}
    </div>
  );
}
