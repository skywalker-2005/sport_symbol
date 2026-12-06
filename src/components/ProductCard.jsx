import { useState } from "react";
import { formatPrice } from "../utils.js";
import { apiAssetUrl } from "../utils/api.js";
import { getCartKey, getProductPrice, getProductVariantName } from "../utils/product.js";
import ProductArtwork from "./ProductArtwork.jsx";
import UiIcon from "./UiIcon.jsx";

export default function ProductCard({
  product,
  quantities,
  isFavorite,
  favoritesLoading,
  isAuthenticated,
  onAdd,
  onToggleFavorite,
  onOpenDetails,
  onRequestLogin,
  index,
}) {
  const [activeImage, setActiveImage] = useState(0);
  const [selectedVariantName, setSelectedVariantName] = useState("");
  const variants = product.variants || [];
  const selectedVariant = getProductVariantName(product, selectedVariantName);
  const cartKey = getCartKey(product.id, selectedVariant);
  const quantity = quantities[cartKey] || 0;
  const inCart = quantity > 0;
  const price = getProductPrice(product, selectedVariant);
  const images = product.imageUrls?.length
    ? product.imageUrls
    : product.imageUrl
      ? [product.imageUrl]
      : [];
  const displayedImage = images.length ? activeImage % images.length : 0;
  const currentImage = images[displayedImage];

  function openDetails(event) {
    if (event.target.closest("button, a, input, select, textarea")) return;
    onOpenDetails(product.id);
  }

  return (
    <article
      className="product-card"
      tabIndex={0}
      aria-label={`Подробнее о товаре: ${product.name}`}
      onClick={openDetails}
      onKeyDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (event.key === "Enter" || event.key === " ")
        ) {
          event.preventDefault();
          onOpenDetails(product.id);
        }
      }}
      style={{
        "--visual-bg": product.background,
        animationDelay: `${Math.min(index * 35, 245)}ms`,
      }}
    >
      <div
        className="product-card__visual"
        onTouchStart={(event) => {
          event.currentTarget.dataset.touchStartX = String(
            event.touches[0].clientX,
          );
        }}
        onTouchEnd={(event) => {
          const startX = Number(event.currentTarget.dataset.touchStartX);
          const delta = event.changedTouches[0].clientX - startX;
          if (images.length > 1 && Math.abs(delta) > 40) {
            setActiveImage(
              (current) =>
                (current + (delta < 0 ? 1 : -1) + images.length) %
                images.length,
            );
          }
        }}
      >
        <span className="product-card__badge">{product.badge}</span>
        <button
          className={`product-card__favorite${isFavorite ? " is-active" : ""}`}
          type="button"
          disabled={isAuthenticated && favoritesLoading}
          aria-label={`${isFavorite ? "Убрать из" : "Добавить в"} избранное: ${product.name}`}
          aria-pressed={isFavorite}
          onClick={(event) => {
            event.stopPropagation();
            if (isAuthenticated) onToggleFavorite(product.id);
            else onRequestLogin();
          }}
        >
          <UiIcon name={isFavorite ? "heart-filled" : "heart"} />
        </button>
        {currentImage ? (
          <img
            className="product-card__photo"
            src={apiAssetUrl(currentImage)}
            alt={`${product.name} — фото ${displayedImage + 1}`}
            loading="lazy"
            decoding="async"
          />
        ) : (
          <ProductArtwork type={product.visual} id={product.id} />
        )}
        {images.length > 1 && (
          <>
            <button
              className="product-card__image-arrow product-card__image-arrow--previous"
              type="button"
              aria-label="Предыдущее фото"
              onClick={(event) => {
                event.stopPropagation();
                setActiveImage(
                  (current) => (current - 1 + images.length) % images.length,
                );
              }}
            >
              ‹
            </button>
            <button
              className="product-card__image-arrow product-card__image-arrow--next"
              type="button"
              aria-label="Следующее фото"
              onClick={(event) => {
                event.stopPropagation();
                setActiveImage((current) => (current + 1) % images.length);
              }}
            >
              ›
            </button>
            <div
              className="product-card__image-pagination"
              aria-label={`Фото ${displayedImage + 1} из ${images.length}`}
            >
              <span aria-live="polite">
                {displayedImage + 1} / {images.length}
              </span>
              {images.map((image, imageIndex) => (
                <button
                  type="button"
                  key={imageIndex}
                  className={imageIndex === displayedImage ? "is-active" : ""}
                  aria-label={`Показать фото ${imageIndex + 1}`}
                  aria-pressed={imageIndex === displayedImage}
                  onClick={(event) => {
                    event.stopPropagation();
                    setActiveImage(imageIndex);
                  }}
                />
              ))}
            </div>
          </>
        )}
      </div>
      <div className="product-card__body">
        <p className="product-card__category">{product.categoryName}</p>
        <h3>{product.name}</h3>
        <p className="product-card__description">{product.description}</p>
        {variants.length > 1 && (
          <label className="product-card__variant">
            <span>Размер</span>
            <select
              value={selectedVariant}
              aria-label={`Размер товара ${product.name}`}
              onChange={(event) => setSelectedVariantName(event.target.value)}
            >
              {variants.map((variant) => (
                <option key={variant.name} value={variant.name}>{variant.name}</option>
              ))}
            </select>
          </label>
        )}
        <div className="product-card__bottom">
          <span className="product-card__price">
            {formatPrice(price)} <small>/ {product.unit}</small>
          </span>
          <button
            className={`product-card__add${inCart ? " is-added" : ""}`}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onAdd(product.id, selectedVariant);
            }}
            aria-label={`Добавить в корзину: ${product.name}`}
          >
            {inCart ? "В корзине" : "В корзину"}
            <span aria-hidden="true">
              {inCart ? <UiIcon name="check" /> : "+"}
            </span>
          </button>
        </div>
      </div>
    </article>
  );
}
