import { useEffect, useRef, useState } from "react";
import { formatPrice } from "../utils.js";
import { apiAssetUrl } from "../utils/api.js";
import { getCartKey, getProductPrice, getProductVariantName } from "../utils/product.js";
import ProductArtwork from "./ProductArtwork.jsx";
import UiIcon from "./UiIcon.jsx";

export default function ProductModal({
  product,
  quantities,
  isFavorite,
  favoritesLoading,
  isAuthenticated,
  onClose,
  onAdd,
  onToggleFavorite,
  onRequestLogin,
}) {
  const [activeImage, setActiveImage] = useState(0);
  const [selectedVariantName, setSelectedVariantName] = useState("");
  const closeButtonRef = useRef(null);
  const variants = product?.variants || [];
  const selectedVariant = getProductVariantName(product, selectedVariantName);
  const cartKey = product ? getCartKey(product.id, selectedVariant) : "";
  const quantity = quantities[cartKey] || 0;
  const price = product ? getProductPrice(product, selectedVariant) : 0;
  const images = product?.imageUrls?.length
    ? product.imageUrls
    : product?.imageUrl
      ? [product.imageUrl]
      : [];
  const displayedImage = images.length ? activeImage % images.length : 0;

  useEffect(() => {
    setActiveImage(0);
    setSelectedVariantName("");
    closeButtonRef.current?.focus();
  }, [product?.id]);

  if (!product) return null;

  function showImage(index) {
    setActiveImage((index + images.length) % images.length);
  }

  function changeImage(direction) {
    showImage(displayedImage + direction);
  }

  return (
    <div className="product-modal-overlay">
      <button className="product-modal__backdrop" type="button" onClick={onClose} aria-label="Закрыть карточку товара" />
      <section
        className="product-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="product-modal-title"
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" && images.length > 1) changeImage(-1);
          if (event.key === "ArrowRight" && images.length > 1) changeImage(1);
        }}
      >
        <button ref={closeButtonRef} className="icon-button product-modal__close" type="button" onClick={onClose} aria-label="Закрыть">
          <UiIcon name="close" />
        </button>
        <div className="product-modal__gallery" style={{ "--visual-bg": product.background }}>
          <span className="product-modal__badge">{product.badge}</span>
          <div className="product-modal__image-stage">
            {images.length
              ? <img src={apiAssetUrl(images[displayedImage])} alt={`${product.name} — фото ${displayedImage + 1}`} />
              : <ProductArtwork type={product.visual} id={`modal-${product.id}`} className="product-modal__art" />}
            {images.length > 1 && (
              <>
                <button className="product-modal__arrow product-modal__arrow--previous" type="button" onClick={() => changeImage(-1)} aria-label="Предыдущее фото">‹</button>
                <button className="product-modal__arrow product-modal__arrow--next" type="button" onClick={() => changeImage(1)} aria-label="Следующее фото">›</button>
              </>
            )}
          </div>
          {images.length > 1 && (
            <div className="product-modal__thumbnails" role="group" aria-label="Фотографии товара">
              {images.map((image, index) => (
                <button
                  type="button"
                  key={index}
                  className={index === displayedImage ? "is-active" : ""}
                  aria-label={`Показать фото ${index + 1}`}
                  aria-pressed={index === displayedImage}
                  onClick={() => showImage(index)}
                >
                  <img src={apiAssetUrl(image)} alt="" />
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="product-modal__details">
          <p className="product-modal__category">{product.categoryName}</p>
          <h2 id="product-modal-title">{product.name}</h2>
          <p className="product-modal__description">{product.description}</p>
          {variants.length > 1 && (
            <label className="product-modal__variant">
              <span>Выберите размер</span>
              <select value={selectedVariant} onChange={(event) => setSelectedVariantName(event.target.value)}>
                {variants.map((variant) => (
                  <option key={variant.name} value={variant.name}>{variant.name}</option>
                ))}
              </select>
            </label>
          )}
          <div className="product-modal__price">
            {formatPrice(price)} <small>/ {product.unit}</small>
          </div>
          {isAuthenticated ? (
            <button
              className={`product-modal__favorite${isFavorite ? " is-active" : ""}`}
              type="button"
              disabled={favoritesLoading}
              aria-pressed={isFavorite}
              onClick={() => onToggleFavorite(product.id)}
            >
              <UiIcon name={isFavorite ? "heart-filled" : "heart"} />
              {isFavorite ? "В избранном" : "Добавить в избранное"}
            </button>
          ) : (
            <button className="product-modal__favorite" type="button" onClick={onRequestLogin}>
              <UiIcon name="heart" /> Войдите, чтобы добавить в избранное
            </button>
          )}
          <button className="button button--red product-modal__add" type="button" onClick={() => onAdd(product.id, selectedVariant)}>
            {quantity ? "Добавить ещё в корзину" : "Добавить в корзину"}
            <span aria-hidden="true">+</span>
          </button>
        </div>
      </section>
    </div>
  );
}
